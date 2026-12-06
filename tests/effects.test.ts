// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The out-edge, and the seam a host implements.
 *
 * Design §2 names `effects` as a module of its own: "the out-edge:
 * send(frame, to), publish(broadcast), setTimer, storeOp — everything the
 * host must perform". It is small, and it exists before the modules that
 * emit into it for one reason: every later module needs somewhere to put its
 * output, and without a shared effect type each would invent a private
 * return shape that would later have to be reconciled.
 *
 * A compile-time test here implements the host-adapter interface with a
 * minimal in-memory host, to prove the seam is sufficient to run the
 * engine. A seam is only sufficient if something can
 * actually be built against it, so this file builds one.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type Envelope } from "../src/codec.js";
import {
  EFFECT_KINDS,
  isEffect,
  publish,
  send,
  setTimer,
  storeOp,
  type Effect,
} from "../src/effects.js";
import type { HostAdapter, HostCapabilities, StateStore, VerifiedPrincipal } from "../src/host.js";

const frame = (type: Envelope["type"], body: Record<string, unknown> = {}): Envelope => ({
  v: PROTOCOL_VERSION,
  type,
  body,
});

describe("the four effects design §2 enumerates (#124)", () => {
  it("has exactly the four the design names, no more", () => {
    // Widening this set is a change to what every host must implement, so it
    // is pinned rather than left to drift: a fifth effect is a deployment
    // artifact change (S4's templates), not an internal detail.
    expect([...EFFECT_KINDS].sort()).toEqual(["publish", "send", "setTimer", "storeOp"]);
  });

  it("addresses a send to one ATTACHMENT and a publish to nobody in particular", () => {
    // Not a member id. A `session/deny` is owed to a client that has no
    // member — being denied is precisely not being given one — and §9's
    // eviction rides "the evicted attachment's own connection, which is what
    // identifies it". The value is the host's transport identity, opaque here.
    const one = send("conn-7", frame("session/welcome"));
    expect(one).toEqual({ kind: "send", to: "conn-7", frame: frame("session/welcome") });

    const all = publish(frame("presence/join", { member: "m3" }));
    expect(all).toEqual({ kind: "publish", frame: frame("presence/join", { member: "m3" }) });
    // A publish has no `to`. The difference is the whole point of two effects
    // rather than one with an optional field: a host that forgot to check the
    // field would broadcast a welcome carrying another member's resume token.
    expect("to" in all).toBe(false);
  });

  it("names a timer rather than handing the host a closure", () => {
    // The engine owns no timers it did not have injected (§2). It asks for
    // one by name and at an absolute time on the injected clock; the host
    // fires it back as an event. A closure would put engine code on the
    // host's callback stack and make the trace non-reproducible.
    const t = setTimer("lease-sweep", 1_234);
    expect(t).toEqual({ kind: "setTimer", name: "lease-sweep", atMs: 1_234 });
  });

  it("carries a storeOp the op pipeline will emit, declared now so the seam is stable", () => {
    // No module emits this yet — the op pipeline is the next slice. It is
    // declared here anyway because the host-adapter contract IS the
    // deployment artifact S4's templates implement, and a host written
    // against a three-effect contract would have to change to accept a
    // fourth. Stated in the PR as a decision taken by default.
    const s = storeOp({ epoch: 2, seq: 101, path: "entities/table-1", intent: { set: 1 }, wid: "w-7" });
    expect(s.kind).toBe("storeOp");
    expect(s.record.seq).toBe(101);
  });

  it("recognises its own effects and refuses anything else", () => {
    for (const e of [send("conn-1", frame("session/bye")), publish(frame("presence/leave")), setTimer("t", 1)]) {
      expect(isEffect(e)).toBe(true);
    }
    for (const notAnEffect of [null, undefined, 42, "send", {}, { kind: "explode" }, { kind: "send" }]) {
      expect(isEffect(notAnEffect), String(notAnEffect)).toBe(false);
    }
  });
});

describe("a host can be built against the seam (#124 test 7)", () => {
  /**
   * The minimal in-memory host. This is the proof: if the contract were
   * missing something the engine needs, this would not compile, and if it
   * demanded something a browser tab cannot provide, this would not be
   * minimal.
   */
  class InMemoryHost implements HostAdapter {
    readonly performed: Effect[] = [];
    private clock = 1_000;
    private counter = 0;

    readonly capabilities: HostCapabilities = {
      now: () => this.clock,
      // §9's wid rule: unique without coordination, and NOT derived from
      // anything two forks compute alike. A per-instance nonce plus a
      // counter conforms; a bare counter does not.
      nonce: () => `n${(this.counter += 1)}`,
    };

    perform(effect: Effect): void {
      this.performed.push(effect);
    }

    /**
     * §4's seam. A host that hands out one shared capability answers the same
     * principal to everyone and says so with `individuates: false`; this one
     * treats the credential as the principal, which individuates.
     */
    verifyPrincipal(credential: unknown): VerifiedPrincipal | null {
      if (typeof credential !== "string" || credential.length === 0) return null;
      return { principal: credential, individuates: true };
    }

    advanceTo(ms: number): void {
      this.clock = ms;
    }
  }

  it("implements the contract with no platform API at all", () => {
    const host = new InMemoryHost();
    host.perform(send("m1", frame("session/welcome")));
    host.perform(publish(frame("presence/join")));
    expect(host.performed).toHaveLength(2);
    expect(host.capabilities.now()).toBe(1_000);
    host.advanceTo(2_000);
    expect(host.capabilities.now()).toBe(2_000);
  });

  it("mints nonces that differ, which is all §9 requires of them", () => {
    const host = new InMemoryHost();
    const drawn = new Set([host.capabilities.nonce(), host.capabilities.nonce(), host.capabilities.nonce()]);
    expect(drawn.size).toBe(3);
  });

  it("answers the one question only a host can answer, and says null for an absent credential", () => {
    // §4: "UNAUTHENTICATED and FORBIDDEN are the only outcomes the protocol
    // sees" — so the seam returns a principal or nothing, never a reason.
    const host = new InMemoryHost();
    expect(host.verifyPrincipal("alice")).toEqual({ principal: "alice", individuates: true });
    for (const bad of [undefined, null, "", 42, {}]) {
      expect(host.verifyPrincipal(bad), String(bad)).toBeNull();
    }
  });

  it("leaves the StateStore optional, because three of the four modes have none", () => {
    // Design §2's per-mode table: peer-authority and instance are in-memory;
    // only endpoint binds the §3.2 contract. A required store would make the
    // tab host carry a stub for something it never calls.
    const host: HostAdapter = new InMemoryHost();
    expect(host.store).toBeUndefined();
  });
});

describe("the StateStore contract, §3.2 verbatim", () => {
  /** A conforming store, in memory, with no TTL enforcement — enough to type-check the shape. */
  class MapStore implements StateStore {
    private readonly map = new Map<string, Uint8Array>();
    async get(key: string): Promise<Uint8Array | null> {
      return this.map.get(key) ?? null;
    }
    async put(key: string, value: Uint8Array): Promise<void> {
      this.map.set(key, value);
    }
    async delete(key: string): Promise<void> {
      this.map.delete(key);
    }
    async cas(key: string, expect_: Uint8Array | null, value: Uint8Array): Promise<boolean> {
      const current = this.map.get(key) ?? null;
      const same =
        current === null || expect_ === null
          ? current === expect_
          : current.length === expect_.length && current.every((b, i) => b === expect_[i]);
      if (!same) return false;
      this.map.set(key, value);
      return true;
    }
  }

  it("has the four calls and no others, cas among them", () => {
    // "cas — the one primitive leases need" (§3.2). It is the call that makes
    // the difference between a store that can fence a lease and one that
    // cannot, so its absence would be a silent downgrade rather than a
    // compile error somewhere obvious.
    const store: StateStore = new MapStore();
    expect(typeof store.get).toBe("function");
    expect(typeof store.put).toBe("function");
    expect(typeof store.delete).toBe("function");
    expect(typeof store.cas).toBe("function");
  });

  it("refuses a cas whose expectation does not match, and takes one that does", async () => {
    const store: StateStore = new MapStore();
    const a = new Uint8Array([1]);
    const b = new Uint8Array([2]);

    expect(await store.cas("lease/s/p", a, b)).toBe(false); // nothing there, expected something
    expect(await store.cas("lease/s/p", null, a)).toBe(true); // nothing there, expected nothing
    expect(await store.cas("lease/s/p", b, a)).toBe(false); // wrong expectation
    expect(await store.cas("lease/s/p", a, b)).toBe(true); // right one
    expect(await store.get("lease/s/p")).toEqual(b);
  });
});
