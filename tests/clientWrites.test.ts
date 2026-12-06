// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The client's ordered writes, leases and snapshot, against a real authority.
 *
 *  1  `submit` is an op/submit the authority applies and broadcasts.
 *  2  `leaseTake` is granted to the first member and denied to a second with
 *     the holder named, as a `lease` event; `leaseRelease` with the granted
 *     token lets the second take it; `leaseRefresh` keeps it.
 *  3  `snapshotRequest` is answered with every path's last write, which the
 *     client reassembles into one `snapshot` event, however many parts.
 *  4  Before a welcome, none of them makes a frame.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type Envelope, type MessageType } from "../src/codec.js";
import type { Effect } from "../src/effects.js";
import type { HostCapabilities, VerifiedPrincipal } from "../src/host.js";
import { createAuthority, type Authority } from "../src/authority.js";
import { createClient, type Client, type ClientEvent } from "../src/client.js";

function fakeHost() {
  let n = 0;
  const capabilities: HostCapabilities = { now: () => 1_000, nonce: () => `n${(n += 1)}` };
  return {
    capabilities,
    verifyPrincipal: (credential: unknown): VerifiedPrincipal | null =>
      typeof credential === "string" && credential.length > 0 ? { principal: credential, individuates: true } : null,
  };
}

const frames = (effects: readonly Effect[], to?: string): Envelope[] =>
  effects
    .filter((e) => to === undefined || !("to" in e) || (e as { to?: string }).to === to)
    .map((e) => ("frame" in e ? e.frame : undefined))
    .filter((f): f is Envelope => f !== undefined);

/** Two clients seated in one authority, and a way to send one's frame and feed both what comes back. */
function seated(): { a: Authority; ann: Client; bob: Client; send(from: "ann" | "bob", text: string | null): Record<"ann" | "bob", ClientEvent[]> } {
  const a = createAuthority({ session: "room-1", snapshotFrom: "ops", host: fakeHost() });
  a.start();
  const ann = createClient({ credential: "ann" });
  const bob = createClient({ credential: "bob" });
  const clients = { ann, bob };
  const send = (from: "ann" | "bob", text: string | null): Record<"ann" | "bob", ClientEvent[]> => {
    if (text === null) throw new Error("no frame");
    const effects = a.deliver(from, text);
    const out: Record<"ann" | "bob", ClientEvent[]> = { ann: [], bob: [] };
    for (const e of effects) {
      if (!("frame" in e) || e.frame === undefined) continue;
      const to = (e as { to?: string }).to;
      for (const who of ["ann", "bob"] as const) {
        if (to === undefined || to === who) out[who].push(...clients[who].receive(encodeFrame(e.frame)));
      }
    }
    return out;
  };
  send("ann", ann.hello());
  send("bob", bob.hello());
  return { a, ann, bob, send };
}

describe("ordered writes (1)", () => {
  it("submit is applied and broadcast with its path and intent", () => {
    const { ann, send } = seated();
    const out = send("ann", ann.submit("entities/tram", { p: [1, 2, 3] }, "w1"));
    expect(out.bob).toContainEqual(expect.objectContaining({ kind: "applied", path: "entities/tram", intent: { p: [1, 2, 3] } }));
  });
});

describe("leases (2)", () => {
  it("are granted to the first, denied to a second naming the holder, and free after a release", () => {
    const { ann, bob, send } = seated();
    const granted = send("ann", ann.leaseTake("entities/tram", "l1")).ann.find((e) => e.kind === "lease");
    expect(granted).toMatchObject({ kind: "lease", rid: "l1", granted: true, path: "entities/tram" });
    const token = (granted as { token: string }).token;
    expect(token.length).toBeGreaterThan(0);

    const denied = send("bob", bob.leaseTake("entities/tram", "l2")).bob.find((e) => e.kind === "lease");
    expect(denied).toMatchObject({ kind: "lease", rid: "l2", granted: false, code: "LEASE_HELD" });
    expect((denied as { holder?: string }).holder).toBe(String(ann.member()));

    const refreshed = send("ann", ann.leaseRefresh(token, "l3")).ann.find((e) => e.kind === "lease");
    expect(refreshed).toMatchObject({ kind: "lease", rid: "l3", granted: true });

    send("ann", ann.leaseRelease(token, "l4"));
    const second = send("bob", bob.leaseTake("entities/tram", "l5")).bob.find((e) => e.kind === "lease");
    expect(second).toMatchObject({ kind: "lease", rid: "l5", granted: true });
  });
});

describe("the snapshot (3)", () => {
  it("is every path's last write, reassembled into one event however many parts", () => {
    const { ann, bob, send } = seated();
    send("ann", ann.submit("entities/tram", { p: [1, 0, 0] }, "w1"));
    send("ann", ann.submit("entities/tram", { p: [2, 0, 0] }, "w2"));
    // Big enough to need more than one part.
    send("ann", ann.submit("entities/sign", { text: "x".repeat(40_000) }, "w3"));
    const events = send("bob", bob.snapshotRequest("s1")).bob.filter((e) => e.kind === "snapshot");
    expect(events).toHaveLength(1);
    const snap = events[0] as Extract<ClientEvent, { kind: "snapshot" }>;
    expect(snap.rid).toBe("s1");
    expect(snap.paths.get("entities/tram")?.intent).toEqual({ p: [2, 0, 0] });
    expect((snap.paths.get("entities/sign")?.intent as { text: string }).text).toHaveLength(40_000);
  });
});

describe("before a welcome (4)", () => {
  it("makes no frame", () => {
    const c = createClient({ credential: "c" });
    expect(c.submit("entities/x", {}, "r")).toBeNull();
    expect(c.leaseTake("entities/x", "r")).toBeNull();
    expect(c.leaseRefresh("t", "r")).toBeNull();
    expect(c.leaseRelease("t", "r")).toBeNull();
    expect(c.snapshotRequest("r")).toBeNull();
  });
});

// The frames are ordinary protocol frames.
it("each is a frame of the protocol's own type", () => {
  const { ann } = seated();
  const type = (text: string | null): MessageType => {
    const decoded = decodeFrame(text!);
    if (!decoded.ok) throw new Error("not a frame");
    return decoded.envelope.type;
  };
  expect(type(ann.submit("entities/x", {}, "r1"))).toBe("op/submit");
  expect(type(ann.leaseTake("entities/x", "r2"))).toBe("lease/take");
  expect(type(ann.leaseRefresh("t", "r3"))).toBe("lease/refresh");
  expect(type(ann.leaseRelease("t", "r4"))).toBe("lease/release");
  expect(type(ann.snapshotRequest("r5"))).toBe("snapshot/request");
  expect(PROTOCOL_VERSION).toBeGreaterThan(0);
});
