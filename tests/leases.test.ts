// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The lease family on the wire: the messages that let a client speak to the
 * lease table. §9's six messages:
 *
 * | `lease/take`    | client → authority | `{ rid, path, ttl? }` |
 * | `lease/grant`   | authority → requester | `{ rid, path, token, expires_at }` |
 * | `lease/deny`    | authority → requester | `{ rid, code, holder?, expires_at?, claim? }` |
 * | `lease/refresh` | client → authority | `{ rid, token }` |
 * | `lease/release` | client → authority | `{ token }` |
 * | `lease/lapsed`  | authority → all | `{ path }` |
 *
 * Three shapes in that table are easy to read past and each changes the code:
 *
 * **`refresh` and `release` address a TOKEN, not a path.** The token
 * "identifies this grant across refreshes", so a client that re-took a path
 * cannot accidentally refresh someone else's grant by naming the path.
 *
 * **`release` carries no `rid` and gets no reply.** Releasing is not a
 * request; §9 also notes a release against a demoted authority "needs none —
 * releasing a lease on a demoted authority is a no-op against state that
 * lapsed with the epoch".
 *
 * **`lease/lapsed` carries only `{ path }`** — no holder, no token — and
 * §10.3 calls it a "sweep notice — the lazy check in authorization is what is
 * authoritative". Correctness never depends on it arriving.
 *
 * §10.3's lifecycle is the script this file follows:
 *
 *   H->>A: lease/take { rid, path }
 *   alt free or lapsed        -> lease/grant { rid, path, token, expires_at }
 *   else live foreign lease   -> lease/deny { rid, code: LEASE_HELD, holder, expires_at }
 *   end
 *   loop while editing        H->>A: lease/refresh { rid, token }
 *   alt done                  H->>A: lease/release { token }
 *   else silence past expiry  A-->>P: lease/lapsed { path }
 *   end
 */
import { describe, expect, it } from "vitest";
import type { Envelope } from "../src/codec.js";
import type { Effect, SendEffect } from "../src/effects.js";
import {
  LEASE_CAP_PER_HOLDER,
  LEASE_DEFAULT_TTL_MS,
  LEASE_MAX_TTL_MS,
  createLeaseTable,
  type LeaseTable,
} from "../src/leaseTable.js";
import { createLeaseHandler, type LeaseHandler } from "../src/leases.js";

const ALICE = 1;
const BOB = 2;

function harness(over: { readOnly?: boolean } = {}) {
  let clock = 1_000;
  const leases: LeaseTable = createLeaseTable({ now: () => clock });
  const handler: LeaseHandler = createLeaseHandler({
    leases,
    now: () => clock,
    ...(over.readOnly === undefined ? {} : { readOnly: over.readOnly }),
  });
  return {
    handler,
    leases,
    advance: (ms: number) => {
      clock += ms;
    },
    at: () => clock,
  };
}

const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const types = (effects: readonly Effect[]) => frames(effects).map((f) => f.type);
const bodyOf = (effects: readonly Effect[], type: string) =>
  frames(effects).find((f) => f.type === type)?.body as Record<string, unknown>;
const sentTo = (effects: readonly Effect[]) => effects.filter((e): e is SendEffect => e.kind === "send").map((e) => e.to);

const take = (h: ReturnType<typeof harness>, member: number, over: Record<string, unknown> = {}) =>
  h.handler.take(member, { rid: "r1", path: "entities/table-1", ...over });

describe("take (#124)", () => {
  it("grants a free path, privately, with the four fields §9 names", () => {
    const h = harness();
    const out = take(h, ALICE);
    expect(types(out)).toEqual(["lease/grant"]);
    expect(sentTo(out)).toEqual([String(ALICE)]);
    const grant = bodyOf(out, "lease/grant");
    expect(Object.keys(grant).sort()).toEqual(["expires_at", "path", "rid", "token"]);
    expect(grant["path"]).toBe("entities/table-1");
    expect(grant["expires_at"]).toBe(h.at() + LEASE_DEFAULT_TTL_MS);
  });

  it("denies a live FOREIGN lease, naming the holder and the expiry", () => {
    const h = harness();
    take(h, BOB);
    const out = take(h, ALICE);
    expect(types(out)).toEqual(["lease/deny"]);
    const deny = bodyOf(out, "lease/deny");
    expect(deny["code"]).toBe("LEASE_HELD");
    expect(deny["holder"]).toBe(String(BOB));
    expect(typeof deny["expires_at"]).toBe("number");
  });

  it("grants a LAPSED path without waiting for a sweep", () => {
    // §10.3's first branch is "free or lapsed", and §5 makes the lazy check
    // authoritative: "a host timer additionally sweeps expired records to
    // broadcast `lease/lapsed`, but correctness never depends on the sweep".
    const h = harness();
    take(h, BOB, { ttlMs: undefined });
    h.advance(LEASE_DEFAULT_TTL_MS + 1);
    expect(types(take(h, ALICE))).toEqual(["lease/grant"]);
  });

  it("lets the holder re-take its own live lease, keeping the token", () => {
    // A client that retries a take it never saw acked must not be told its
    // own object is held, and must not be handed a second token for one grant.
    const h = harness();
    const first = bodyOf(take(h, ALICE), "lease/grant");
    const again = bodyOf(take(h, ALICE), "lease/grant");
    expect(again["token"]).toBe(first["token"]);
  });

  it("honours a ttl, and refuses one outside the documented bounds", () => {
    // §7: "lease TTL default 30 s, maximum 300 s", and every number there is
    // "proposed-tunable above frozen floors". A ttl outside them is a bounds
    // violation, which §7 refuses at the validation step "before anything
    // stateful runs" — so it is INVALID_MESSAGE on `error/notice`, like any
    // other shape refusal, rather than a `lease/deny` code that would have to
    // be invented.
    const h = harness();
    expect(bodyOf(take(h, ALICE, { ttl: 5_000 }), "lease/grant")["expires_at"]).toBe(h.at() + 5_000);
    for (const ttl of [0, -1, LEASE_MAX_TTL_MS + 1, 1.5, "30000"]) {
      const out = take(h, BOB, { path: "entities/chair", ttl });
      expect(types(out), String(ttl)).toEqual(["error/notice"]);
      expect(bodyOf(out, "error/notice")["code"]).toBe("INVALID_MESSAGE");
    }
  });

  it("refuses a holder past the per-holder cap, and the code is a judgement call", () => {
    // §7: "lease cap per holder (proposed 32)". The closed error set has no
    // code meaning "you hold too many" — FORBIDDEN asserts the principal
    // lacks the grant, READ_ONLY that the session takes no writes,
    // NOT_AUTHORITY that someone else should be asked, and LEASE_HELD that
    // this path is occupied, which it is not. CONFLICT is the only one that
    // says "the state you asked for is not available" without asserting
    // something false. A dedicated LEASE_CAP code would say it exactly.
    const h = harness();
    for (let i = 0; i < LEASE_CAP_PER_HOLDER; i++) take(h, ALICE, { path: `entities/thing-${i}` });
    const out = take(h, ALICE, { path: "entities/one-too-many" });
    expect(types(out)).toEqual(["lease/deny"]);
    expect(bodyOf(out, "lease/deny")["code"]).toBe("CONFLICT");
  });

  it("refuses a malformed take with error/notice, not a deny", () => {
    // `lease/deny`'s codes are LEASE_HELD, FORBIDDEN, READ_ONLY and
    // NOT_AUTHORITY (§9's error table). INVALID_MESSAGE rides `op/reject` and
    // `error/notice` and nothing else, so a shape violation cannot wear a
    // lease denial.
    const h = harness();
    for (const body of [{}, { rid: "r1" }, { path: "p" }, { rid: 7, path: "entities/x" }, { rid: "r1", path: ".." }]) {
      const out = h.handler.take(ALICE, body as Record<string, unknown>);
      expect(types(out), JSON.stringify(body)).toEqual(["error/notice"]);
      expect(bodyOf(out, "error/notice")["code"]).toBe("INVALID_MESSAGE");
    }
  });
});

describe("refresh — by TOKEN, so a holder always learns its standing (#124)", () => {
  it("extends the grant and returns a renewed expiry on the same token", () => {
    // §7: "`refresh` extends to now + ttl" — an absolute reset from the clock
    // sample, never an addition to what was left.
    const h = harness();
    const granted = bodyOf(take(h, ALICE), "lease/grant");
    h.advance(10_000);
    const out = h.handler.refresh(ALICE, { rid: "r2", token: granted["token"] });
    expect(types(out)).toEqual(["lease/grant"]);
    const renewed = bodyOf(out, "lease/grant");
    expect(renewed["token"]).toBe(granted["token"]);
    expect(renewed["expires_at"]).toBe(h.at() + LEASE_DEFAULT_TTL_MS);
    expect(renewed["path"]).toBe("entities/table-1");
  });

  it("refuses a token belonging to another member", () => {
    // The token identifies a grant, so possession of someone else's would
    // otherwise let a bystander hold a path open indefinitely.
    const h = harness();
    const granted = bodyOf(take(h, ALICE), "lease/grant");
    const out = h.handler.refresh(BOB, { rid: "r2", token: granted["token"] });
    expect(types(out)).toEqual(["lease/deny"]);
  });

  it("refuses a lapsed token, and says so rather than resurrecting the grant", () => {
    // "refresh extends a grant, it does not resurrect one" — the path may
    // already belong to someone else by now.
    const h = harness();
    const granted = bodyOf(take(h, ALICE), "lease/grant");
    h.advance(LEASE_DEFAULT_TTL_MS + 1);
    const out = h.handler.refresh(ALICE, { rid: "r2", token: granted["token"] });
    expect(types(out)).toEqual(["lease/deny"]);
    // The same judgement as the cap: no code in the closed set means "your
    // grant is gone and the path is free". LEASE_HELD would tell the client
    // the path is occupied and stop it re-taking, which is the one answer
    // that would actively mislead. A dedicated LEASE_LAPSED code would say
    // it exactly.
    expect(bodyOf(out, "lease/deny")["code"]).toBe("CONFLICT");
    expect(h.leases.holderOf("entities/table-1")).toBeUndefined();
  });

  it("does NOT name the new holder when the path was taken after the lapse", () => {
    // Worth pinning as a deliberate limit rather than leaving it to be
    // discovered. A refresh addresses a token; once the grant lapses the token
    // names nothing, so this module cannot say which path it meant, let alone
    // who holds that path now.
    //
    // Naming the new holder would mean remembering every token ever minted,
    // for the life of the session, purely to improve one error message — an
    // unbounded map §9 does not ask for. The client already knows the path it
    // asked about; it can re-`take` and be told exactly who has it.
    const h = harness();
    const granted = bodyOf(take(h, ALICE), "lease/grant");
    h.advance(LEASE_DEFAULT_TTL_MS + 1);
    take(h, BOB);
    expect(bodyOf(h.handler.refresh(ALICE, { rid: "r2", token: granted["token"] }), "lease/deny")["code"]).toBe(
      "CONFLICT",
    );
    // And the re-take does say so, which is the path that carries the answer.
    const deny = bodyOf(take(h, ALICE), "lease/deny");
    expect(deny["code"]).toBe("LEASE_HELD");
    expect(deny["holder"]).toBe(String(BOB));
  });

  it("refuses an unknown token the same way as a lapsed one", () => {
    const h = harness();
    expect(types(h.handler.refresh(ALICE, { rid: "r2", token: "never-minted" }))).toEqual(["lease/deny"]);
  });

  it("refuses a malformed refresh with error/notice", () => {
    const h = harness();
    for (const body of [{}, { rid: "r2" }, { token: "t" }, { rid: "r2", token: 7 }]) {
      expect(types(h.handler.refresh(ALICE, body as Record<string, unknown>))).toEqual(["error/notice"]);
    }
  });
});

describe("release — no rid, no reply (#124)", () => {
  it("frees the path and answers nothing at all", () => {
    const h = harness();
    const granted = bodyOf(take(h, ALICE), "lease/grant");
    expect(h.handler.release(ALICE, { token: granted["token"] })).toEqual([]);
    expect(h.leases.holderOf("entities/table-1")).toBeUndefined();
  });

  it("is a no-op for a token that is not the caller's, and still says nothing", () => {
    // §9 gives the message no reply at all, so a refusal has nowhere to go.
    // Silence is the contract, and the table is what protects the holder.
    const h = harness();
    const granted = bodyOf(take(h, ALICE), "lease/grant");
    expect(h.handler.release(BOB, { token: granted["token"] })).toEqual([]);
    expect(h.leases.holderOf("entities/table-1")).toBe(String(ALICE));
  });

  it("is a no-op for an unknown or malformed token", () => {
    const h = harness();
    expect(h.handler.release(ALICE, { token: "never-minted" })).toEqual([]);
    expect(h.handler.release(ALICE, {})).toEqual([]);
  });
});

describe("the sweep, which is a notice and not the enforcement (#124)", () => {
  it("broadcasts one lease/lapsed per expired path, carrying only the path", () => {
    const h = harness();
    take(h, ALICE);
    take(h, BOB, { path: "entities/chair" });
    h.advance(LEASE_DEFAULT_TTL_MS + 1);
    const out = h.handler.sweep();
    expect(types(out)).toEqual(["lease/lapsed", "lease/lapsed"]);
    for (const e of out) expect(e.kind).toBe("publish");
    // The table reports oldest expiry first and breaks ties by path, so the
    // order is a property of the table rather than of insertion. The bodies
    // carry the path and nothing else.
    expect(frames(out).map((f) => f.body)).toEqual([{ path: "entities/chair" }, { path: "entities/table-1" }]);
  });

  it("reports each lapse exactly once", () => {
    const h = harness();
    take(h, ALICE);
    h.advance(LEASE_DEFAULT_TTL_MS + 1);
    expect(h.handler.sweep()).toHaveLength(1);
    expect(h.handler.sweep()).toEqual([]);
  });

  it("says nothing when nothing has lapsed", () => {
    const h = harness();
    take(h, ALICE);
    expect(h.handler.sweep()).toEqual([]);
  });
});

describe("a converted session grants nothing (#124)", () => {
  it("answers READ_ONLY to a take, and to a refresh", () => {
    // §9's READ_ONLY row names this failure directly: a converted session
    // that answered only `op/submit` would leave "a lease holder re-taking
    // forever".
    const h = harness({ readOnly: true });
    expect(bodyOf(take(h, ALICE), "lease/deny")["code"]).toBe("READ_ONLY");
    expect(bodyOf(h.handler.refresh(ALICE, { rid: "r2", token: "t" }), "lease/deny")["code"]).toBe("READ_ONLY");
    expect(h.leases.size()).toBe(0);
  });

  it("still accepts a release, because giving something up is never a write", () => {
    const h = harness();
    const granted = bodyOf(take(h, ALICE), "lease/grant");
    const converted = createLeaseHandler({ leases: h.leases, now: h.at, readOnly: true });
    expect(converted.release(ALICE, { token: granted["token"] })).toEqual([]);
    expect(h.leases.holderOf("entities/table-1")).toBeUndefined();
  });
});
