// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The authority: the modules composed into one `events in → effects out`.
 *
 * Every module in `src/` is pure and separately tested; the authority is what
 * joins them. Without it a host adapter would have to decode frames, route by
 * type, translate the two addressing schemes the modules use, and re-arm the
 * lease sweep itself, which is exactly the engine work the design says lives
 * on the engine's side of the seam (§2: "the host adapter is the only
 * platform-aware code").
 *
 * A scripted fake host drives a full session — join → op → lease
 * take/refresh/expiry → checkpoint → leave — and the trace is byte-identical
 * across two runs.
 *
 * Two addressing schemes meet here, and the test pins the seam between
 * them. The session addresses an ATTACHMENT (§9: `session/bye { superseded }`
 * "is sent ON the evicted attachment's own connection"), because before a
 * welcome there is no member to address. The lease handler, op pipeline and
 * checkpointer address a MEMBER, because a lease is held by a member and a
 * member may change attachments. The authority is the one place that knows
 * both maps, so it is the one place `to: "1"` becomes `to: <that member's
 * socket>` — and a host that received `to: "1"` would have nowhere to send it.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeFrame, type Envelope, type MessageType } from "../src/codec.js";
import type { Effect, PublishEffect, SendEffect, SetTimerEffect } from "../src/effects.js";
import type { HostCapabilities, VerifiedPrincipal } from "../src/host.js";
import { createAuthority, LEASE_SWEEP_TIMER, type Authority } from "../src/authority.js";
import { createClient } from "../src/client.js";

/** A host stand-in: a clock that only moves when a test moves it, and countable nonces. */
function fakeHost() {
  let clock = 1_000;
  let n = 0;
  const capabilities: HostCapabilities = { now: () => clock, nonce: () => `n${(n += 1)}` };
  return {
    capabilities,
    verifyPrincipal: (credential: unknown): VerifiedPrincipal | null =>
      typeof credential === "string" && credential.length > 0
        ? { principal: credential, individuates: true }
        : null,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const authority = (over: Partial<Parameters<typeof createAuthority>[0]> = {}): Authority =>
  createAuthority({
    session: "room-1",
    snapshotFrom: "https://example.test/world/snapshot.json",
    host: fakeHost(),
    ...over,
  });

/** A client→authority frame, on the wire. */
const wire = (type: MessageType, body: Record<string, unknown> = {}): string =>
  encodeFrame({ v: PROTOCOL_VERSION, type, body });

const hello = (credential = "alice", tag?: string): string =>
  wire("session/hello", tag === undefined ? { v: PROTOCOL_VERSION, channels: ["ops"], credential } : { v: PROTOCOL_VERSION, channels: ["ops"], credential, tag });

const sent = (effects: readonly Effect[]): SendEffect[] => effects.filter((e): e is SendEffect => e.kind === "send");
const published = (effects: readonly Effect[]): PublishEffect[] =>
  effects.filter((e): e is PublishEffect => e.kind === "publish");
const timers = (effects: readonly Effect[]): SetTimerEffect[] =>
  effects.filter((e): e is SetTimerEffect => e.kind === "setTimer");
const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const types = (effects: readonly Effect[]) => frames(effects).map((f) => f.type);

/** The member id a welcome minted. */
const memberOf = (effects: readonly Effect[]): number => {
  const welcome = frames(effects).find((f) => f.type === "session/welcome");
  if (welcome === undefined) throw new Error(`no welcome in ${types(effects).join(",")}`);
  return welcome.body["member"] as number;
};

describe("attach and depart through the authority (#124 test 6)", () => {
  it("welcomes an attachment and announces it to everyone", () => {
    const a = authority();
    const effects = a.deliver("sock-A", hello("alice"));
    expect(types(effects)).toEqual(["session/welcome", "presence/join"]);
    // The welcome goes to the socket that said hello — attachment-addressed.
    expect(sent(effects)[0]!.to).toBe("sock-A");
    // Member 0 is the creator (§9); the first attacher is member 1.
    expect(memberOf(effects)).toBe(1);
  });

  it("a second attachment's welcome carries the first in its roster", () => {
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    const effects = a.deliver("sock-B", hello("bob"));
    const welcome = frames(effects).find((f) => f.type === "session/welcome")!;
    const roster = welcome.body["roster"] as Array<{ member: number; principal: string }>;
    expect(roster.map((r) => r.principal)).toContain("alice");
    expect(roster.map((r) => r.principal)).toContain("bob");
    expect(memberOf(effects)).toBe(2);
  });

  it("a graceful bye is the ONE departure signal, with reason bye", () => {
    const a = authority();
    const member = memberOf(a.deliver("sock-A", hello("alice")));
    const effects = a.deliver("sock-A", wire("session/bye", { reason: "leaving" }));
    expect(types(effects)).toEqual(["presence/leave"]);
    expect(frames(effects)[0]!.body).toMatchObject({ member, reason: "bye" });
  });

  it("the transport's liveness verdict is a detach: presence/leave with reason lost, gen-scoped", () => {
    const a = authority();
    const joined = a.deliver("sock-A", hello("alice"));
    const join = frames(joined).find((f) => f.type === "presence/join")!;
    const effects = a.detach("sock-A");
    expect(types(effects)).toEqual(["presence/leave"]);
    expect(frames(effects)[0]!.body).toMatchObject({
      member: join.body["member"],
      gen: join.body["gen"],
      reason: "lost",
    });
    // A socket the authority never welcomed has nothing to say goodbye to.
    expect(a.detach("sock-never")).toEqual([]);
    // And a second verdict for the same socket is not a second departure.
    expect(a.detach("sock-A")).toEqual([]);
  });
});

describe("the wire is hostile-capable: validation before anything stateful (§7)", () => {
  it("a frame that does not decode gets error/notice with the codec's code, and nothing else", () => {
    const a = authority();
    const effects = a.deliver("sock-A", "{not json");
    expect(types(effects)).toEqual(["error/notice"]);
    expect(frames(effects)[0]!.body).toMatchObject({ code: "MALFORMED" });
    expect(sent(effects)[0]!.to).toBe("sock-A");
    // A frame of an unknown type is UNKNOWN_TYPE, not a version complaint.
    const unknown = a.deliver("sock-A", JSON.stringify({ v: PROTOCOL_VERSION, type: "nope/nope", body: {} }));
    expect(frames(unknown)[0]!.body).toMatchObject({ code: "UNKNOWN_TYPE" });
  });

  it("anything but hello from an attachment that never said hello is UNAUTHENTICATED", () => {
    const a = authority();
    const effects = a.deliver("sock-A", wire("op/submit", { rid: "r1", path: "x", intent: {} }));
    expect(types(effects)).toEqual(["session/deny"]);
    expect(frames(effects)[0]!.body).toEqual({ code: "UNAUTHENTICATED" });
    expect(sent(effects)[0]!.to).toBe("sock-A");
  });

  it("an authority-to-client message arriving FROM a client is INVALID_MESSAGE, never acted on", () => {
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    // A client cannot mint a presence/join for a member that does not exist.
    const effects = a.deliver("sock-A", wire("presence/join", { member: 99, gen: 0, tiebreak: "x", principal: "mallory", individuates: true }));
    expect(types(effects)).toEqual(["error/notice"]);
    expect(frames(effects)[0]!.body).toMatchObject({ code: "INVALID_MESSAGE" });
    expect(published(effects)).toEqual([]);
    expect(a.roster().map((r) => r.principal)).not.toContain("mallory");
  });

  it("authority/* has no meaning at a fixed authority and says so", () => {
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    const effects = a.deliver("sock-A", wire("authority/claim", { epoch: 9, rank: 1, tiebreak: "z", last_seq: 0 }));
    expect(types(effects)).toEqual(["error/notice"]);
    expect(frames(effects)[0]!.body).toMatchObject({ code: "INVALID_MESSAGE" });
  });
});

describe("the ephemera: relayed, and stamped by the authority, never by the sender (§10.7)", () => {
  it("state/transform is published to all with `member` set from the attachment, overriding any claim", () => {
    const a = authority();
    const alice = memberOf(a.deliver("sock-A", hello("alice")));
    a.deliver("sock-B", hello("bob"));
    const effects = a.deliver(
      "sock-A",
      wire("state/transform", { member: 42, position: { x: 1, y: 2, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }),
    );
    expect(types(effects)).toEqual(["state/transform"]);
    expect(published(effects)).toHaveLength(1);
    expect(frames(effects)[0]!.body).toEqual({
      member: alice,
      position: { x: 1, y: 2, z: 3 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    });
  });

  it("presence/chat is reliable by class: relayed on the ops channel, member stamped", () => {
    const a = authority();
    const bob = memberOf(a.deliver("sock-B", hello("bob")));
    const effects = a.deliver("sock-B", wire("presence/chat", { member: 0, text: "hi" }));
    expect(published(effects)).toHaveLength(1);
    expect(frames(effects)[0]!).toMatchObject({ type: "presence/chat", body: { member: bob, text: "hi" } });
  });

  it("presence/present: a member presents itself again while attached; its roster entry takes the new tag and avatar, relayed member-stamped", () => {
    const a = authority();
    const bob = memberOf(a.deliver("sock-B", hello("bob", "Anonymous Kangaroo")));
    const before = a.roster().find((e) => e.member === bob)!;
    const effects = a.deliver("sock-B", wire("presence/present", { member: 0, tag: "Dylan", avatar: "https://avatars.example/dylan.glb" }));
    expect(published(effects)).toHaveLength(1);
    expect(frames(effects)[0]!).toMatchObject({ type: "presence/present", body: { member: bob, tag: "Dylan", avatar: "https://avatars.example/dylan.glb" } });
    const after = a.roster().find((e) => e.member === bob)!;
    expect(after).toMatchObject({ tag: "Dylan", avatar: "https://avatars.example/dylan.glb" });
    // The same seat: presenting is not a new attachment.
    expect({ gen: after.gen, tiebreak: after.tiebreak, principal: after.principal }).toEqual({ gen: before.gen, tiebreak: before.tiebreak, principal: before.principal });
    // A newcomer's welcome carries the new presentation.
    const welcome = frames(a.deliver("sock-C", hello("carol"))).find((f) => f.type === "session/welcome")!;
    expect((welcome.body["roster"] as Array<Record<string, unknown>>).find((e) => e["member"] === bob)).toMatchObject({ tag: "Dylan" });
  });

  it("presence/present keeps only what a hello would: an avatar that is not an https URL is dropped, a field left out is cleared", () => {
    const a = authority();
    const bob = memberOf(a.deliver("sock-B", hello("bob", "Bob")));
    const effects = a.deliver("sock-B", wire("presence/present", { tag: "Robert", avatar: "http://insecure.example/x.glb" }));
    expect(frames(effects)[0]!.body).toEqual({ member: bob, tag: "Robert" });
    expect(a.roster().find((e) => e.member === bob)).not.toHaveProperty("avatar");
    a.deliver("sock-B", wire("presence/present", {}));
    expect(a.roster().find((e) => e.member === bob)).not.toHaveProperty("tag");
    // Not attached: nothing is relayed.
    expect(published(a.deliver("sock-X", wire("presence/present", { tag: "Nobody" })))).toEqual([]);
  });

  it("signal/* is relayed to the NAMED member's attachment, with the sender stamped", () => {
    const a = authority();
    const alice = memberOf(a.deliver("sock-A", hello("alice")));
    const bob = memberOf(a.deliver("sock-B", hello("bob")));
    const effects = a.deliver("sock-A", wire("signal/offer", { to: bob, sdp: "v=0" }));
    expect(sent(effects)).toHaveLength(1);
    expect(sent(effects)[0]!.to).toBe("sock-B");
    expect(frames(effects)[0]!).toMatchObject({ type: "signal/offer", body: { to: bob, from: alice, sdp: "v=0" } });
    // Naming a member that is not in the room goes nowhere, with a notice.
    const nowhere = a.deliver("sock-A", wire("signal/offer", { to: 77, sdp: "v=0" }));
    expect(types(nowhere)).toEqual(["error/notice"]);
  });
});

describe("member-addressed modules reach the right socket", () => {
  it("lease/take answers on the attachment, not on the member id", () => {
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    const effects = a.deliver("sock-A", wire("lease/take", { rid: "r1", path: "entities/table-1" }));
    expect(types(effects)).toEqual(["lease/grant"]);
    // The lease handler said `send("1", …)`. A host cannot deliver to "1".
    expect(sent(effects)[0]!.to).toBe("sock-A");
  });

  it("op/submit is accepted to the submitter and applied to everyone, store before publish", () => {
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    a.deliver("sock-B", hello("bob"));
    const effects = a.deliver("sock-A", wire("op/submit", { rid: "r1", path: "entities/table-1", intent: { move: 1 } }));
    expect(effects.map((e) => e.kind)).toEqual(["storeOp", "send", "publish"]);
    expect(sent(effects)[0]!.to).toBe("sock-A");
    expect(sent(effects)[0]!.frame.type).toBe("op/accept");
    expect(published(effects)[0]!.frame.type).toBe("op/apply");
    expect(published(effects)[0]!.frame.body).toMatchObject({ seq: 1, path: "entities/table-1", intent: { move: 1 } });
  });

  it("a lease held by another member fences the op, and the reject names the holder", () => {
    const a = authority();
    const alice = memberOf(a.deliver("sock-A", hello("alice")));
    a.deliver("sock-B", hello("bob"));
    a.deliver("sock-A", wire("lease/take", { rid: "r1", path: "entities/table-1" }));
    const effects = a.deliver("sock-B", wire("op/submit", { rid: "r2", path: "entities/table-1", intent: {} }));
    expect(types(effects)).toEqual(["op/reject"]);
    expect(sent(effects)[0]!.to).toBe("sock-B");
    expect(frames(effects)[0]!.body).toMatchObject({ code: "LEASE_HELD", holder: String(alice) });
  });

  it("checkpoint/propose at the current position is accepted to everyone", () => {
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    a.deliver("sock-A", wire("op/submit", { rid: "r1", path: "p", intent: {} }));
    const effects = a.deliver("sock-A", wire("checkpoint/propose", { rid: "c1", based_on: { epoch: 0, seq: 1 }, state_ref: "blob:1" }));
    expect(types(effects)).toEqual(["checkpoint/accept"]);
    expect(published(effects)).toHaveLength(1);
  });

  it("snapshot/request at a URL-snapshot authority is a shape violation: the welcome already said where", () => {
    // The red for this case expected `snapshot/reject`. §9's error table
    // gives that message ONE code, NOT_AUTHORITY, and this authority has not
    // demoted — so the reject cannot honestly be sent. The checkpointer sets
    // the precedent: "a shape violation here cannot wear a checkpoint
    // rejection". Same rule, same answer: error/notice INVALID_MESSAGE.
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    const effects = a.deliver("sock-A", wire("snapshot/request", { rid: "s1" }));
    expect(types(effects)).toEqual(["error/notice"]);
    expect(frames(effects)[0]!.body).toMatchObject({ code: "INVALID_MESSAGE" });
    expect(String(frames(effects)[0]!.body["detail"])).toContain("https://example.test/world/snapshot.json");
    expect(sent(effects)[0]!.to).toBe("sock-A");
  });
});

describe("the lease sweep is the engine's timer, re-armed by the engine", () => {
  it("start arms the sweep; the sweep lapses expired leases and re-arms itself", () => {
    const host = fakeHost();
    const a = authority({ host });
    const armed = a.start();
    expect(timers(armed).map((t) => t.name)).toEqual([LEASE_SWEEP_TIMER]);

    a.deliver("sock-A", hello("alice"));
    a.deliver("sock-A", wire("lease/take", { rid: "r1", path: "entities/table-1", ttl: 1_000 }));

    // Before expiry: nothing lapses, the timer is re-armed.
    host.advance(500);
    const early = a.timer(LEASE_SWEEP_TIMER);
    expect(types(early)).toEqual([]);
    expect(timers(early)).toHaveLength(1);

    // After expiry: one lease/lapsed, broadcast, and re-armed again.
    host.advance(600);
    const late = a.timer(LEASE_SWEEP_TIMER);
    expect(types(late)).toEqual(["lease/lapsed"]);
    expect(published(late)[0]!.frame.body).toEqual({ path: "entities/table-1" });
    expect(timers(late)).toHaveLength(1);
  });

  it("a timer the engine never armed is ignored", () => {
    const a = authority();
    expect(a.timer("candidacy")).toEqual([]);
  });
});

describe("determinism (#124 test 2): the same script yields byte-identical traces", () => {
  /** join → op → lease take/refresh/expiry → checkpoint → leave, all through the wire. */
  function script(): string {
    const host = fakeHost();
    const a = authority({ host });
    const trace: Effect[] = [];
    const run = (effects: Effect[]) => trace.push(...effects);
    run(a.start());
    run(a.deliver("sock-A", hello("alice", "Alice")));
    run(a.deliver("sock-B", hello("bob")));
    run(a.deliver("sock-A", wire("op/submit", { rid: "r1", path: "entities/table-1", intent: { set: "x" } })));
    run(a.deliver("sock-A", wire("lease/take", { rid: "r2", path: "entities/table-1", ttl: 1_000 })));
    const grant = trace.find((e) => "frame" in e && e.frame.type === "lease/grant")!;
    const token = ("frame" in grant ? grant.frame.body["token"] : undefined) as string;
    host.advance(400);
    run(a.deliver("sock-A", wire("lease/refresh", { rid: "r3", token })));
    // A refresh with no ttl resets to the 30 s DEFAULT, not the lease's own
    // 1 s — the table's reading of §7's "extends to now + ttl". Advancing
    // only past the lease's own ttl would lapse nothing, so the clock moves
    // past the default.
    host.advance(31_000);
    run(a.timer(LEASE_SWEEP_TIMER));
    run(a.deliver("sock-A", wire("checkpoint/propose", { rid: "c1", based_on: { epoch: 0, seq: 1 }, state_ref: "blob:1" })));
    run(a.deliver("sock-B", wire("state/transform", { position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } })));
    run(a.deliver("sock-B", wire("session/bye", {})));
    run(a.detach("sock-A"));
    return JSON.stringify(trace);
  }

  it("two runs, one trace", () => {
    const first = script();
    const second = script();
    expect(second).toBe(first);
    // And the trace is the session the design's diagrams draw, in order.
    const kinds = (JSON.parse(first) as Effect[]).map((e) => ("frame" in e ? e.frame.type : e.kind));
    expect(kinds).toEqual([
      "setTimer",
      "session/welcome",
      "presence/join",
      "session/welcome",
      "presence/join",
      "storeOp",
      "op/accept",
      "op/apply",
      "lease/grant",
      "lease/grant",
      "lease/lapsed",
      "setTimer",
      "checkpoint/accept",
      "state/transform",
      "presence/leave",
      "presence/leave",
    ]);
  });
});

describe("a late joiner's position in the ordered stream", () => {
  it("a welcome names the CURRENT world_seq, so a client that joins after ops applies the next one rather than reading a gap", () => {
    const a = authority();
    a.deliver("sock-A", hello("alice"));
    // Three ops ordered before anyone else arrives.
    for (const rid of ["r1", "r2", "r3"]) a.deliver("sock-A", wire("op/submit", { rid, path: "things/one", intent: { n: rid } }));
    const joined = a.deliver("sock-B", hello("bob"));
    const welcome = frames(joined).find((f) => f.type === "session/welcome")!;
    expect(welcome.body["world_seq"]).toBe(3);

    // A real client, welcomed by that frame, takes the fourth op as applied.
    const bob = createClient({ credential: "bob" });
    bob.receive(encodeFrame(welcome));
    const next = a.deliver("sock-A", wire("op/submit", { rid: "r4", path: "things/one", intent: { n: "r4" } }));
    const apply = frames(next).find((f) => f.type === "op/apply")!;
    expect(bob.receive(encodeFrame(apply))).toEqual([expect.objectContaining({ kind: "applied", seq: 4, path: "things/one" })]);
  });
});
