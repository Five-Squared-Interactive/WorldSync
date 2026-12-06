// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The client: what a shell runs to be IN a session.
 *
 * Sans-I/O like the authority it talks to: frames in, events out, and the
 * one thing it knows how to do on its own is build the frames a shell needs
 * to send. No socket, no timer, no clock — the shell owns those, which is
 * what lets this file drive a whole attachment with strings.
 *
 * The rules pinned here are the ones §9 writes as MUSTs for a client, each
 * quoted at its test: a `presence/leave` older than the last-seen `gen` is
 * IGNORED; a welcome REPLACES the roster and never merges into it; ordered
 * frames obey §6's gap rule; and an attachment's own ephemera echo is
 * dropped, because the authority publishes to everyone including the
 * sender.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type Envelope, type MessageType } from "../src/codec.js";
import { createClient, type Client, type ClientEvent } from "../src/client.js";

const client = (over: Partial<Parameters<typeof createClient>[0]> = {}): Client =>
  createClient({ credential: "alice", ...over });

/** An authority→client frame, on the wire. */
const wire = (type: MessageType, body: Record<string, unknown> = {}, seq?: number): string =>
  encodeFrame(seq === undefined ? { v: PROTOCOL_VERSION, type, body } : { v: PROTOCOL_VERSION, type, body, seq });

const decode = (text: string): Envelope => {
  const result = decodeFrame(text);
  if (!result.ok) throw new Error(`the client emitted a frame the codec refuses: ${result.code}`);
  return result.envelope;
};

const entry = (member: number, gen = 0, principal = `p${member}`) => ({
  member,
  gen,
  tiebreak: `t${member}`,
  principal,
  individuates: true,
});

const welcome = (member: number, roster: ReturnType<typeof entry>[], over: Record<string, unknown> = {}): string =>
  wire("session/welcome", {
    session: "room-1",
    member,
    gen: 0,
    tiebreak: `t${member}`,
    epoch: 4,
    world_seq: 10,
    channels: ["ops"],
    roster,
    snapshot_from: "https://example.test/snapshot.json",
    resume: "tok-1",
    ...over,
  });

const kinds = (events: readonly ClientEvent[]) => events.map((e) => e.kind);

describe("attaching", () => {
  it("hello carries the protocol version, the ops channel, the credential and the tag", () => {
    const c = client({ tag: "Alice" });
    const frame = decode(c.hello());
    expect(frame.type).toBe("session/hello");
    expect(frame.body).toEqual({ v: PROTOCOL_VERSION, channels: ["ops"], credential: "alice", tag: "Alice" });
    // No tag, no key: the grammar carries `tag?`, not `tag: undefined`.
    expect("tag" in decode(client().hello()).body).toBe(false);
  });

  it("a credential that changes (a fresh ticket for each attach) goes in the next hello", () => {
    const c = client();
    c.useCredential("ticket-2");
    expect(decode(c.hello()).body["credential"]).toBe("ticket-2");
  });

  it("a welcome seats the client: member, epoch, world_seq and the roster it shipped", () => {
    const c = client();
    expect(c.member()).toBeUndefined();
    const events = c.receive(welcome(2, [entry(0), entry(1), entry(2)]));
    expect(kinds(events)).toEqual(["welcomed"]);
    expect(events[0]).toMatchObject({ kind: "welcomed", member: 2, epoch: 4, worldSeq: 10, session: "room-1" });
    expect(c.member()).toBe(2);
    expect(c.roster().map((r) => r.member)).toEqual([0, 1, 2]);
  });

  it("after a welcome, hello carries the resume token — the same-authority fast path (§6)", () => {
    const c = client();
    c.receive(welcome(2, [entry(2)]));
    expect(decode(c.hello()).body).toMatchObject({ resume: "tok-1" });
  });

  it("a second welcome REPLACES the roster; it never merges (§9)", () => {
    const c = client();
    c.receive(welcome(2, [entry(0), entry(1), entry(2)]));
    c.receive(welcome(2, [entry(0), entry(2), entry(3)], { resume: "tok-2" }));
    // Member 1 was in the first roster and not the second. Merging would
    // keep it — "members the surviving chain never had", the ghost §10.6 closes.
    expect(c.roster().map((r) => r.member)).toEqual([0, 2, 3]);
    expect(decode(c.hello()).body).toMatchObject({ resume: "tok-2" });
  });

  it("a deny is an event, and a superseded bye is an event; neither throws", () => {
    const c = client();
    expect(c.receive(wire("session/deny", { code: "UNAUTHENTICATED" }))).toEqual([
      { kind: "denied", code: "UNAUTHENTICATED", body: { code: "UNAUTHENTICATED" } },
    ]);
    c.receive(welcome(2, [entry(2)]));
    expect(c.receive(wire("session/bye", { reason: "superseded" }))).toEqual([{ kind: "bye", reason: "superseded" }]);
  });

  it("a RESUME_EXPIRED deny voids the token: the next hello is a fresh one (#315)", () => {
    // The authority restarted (a new epoch voids every token, §6). Offering
    // the dead token again would be refused forever; the shell's reconnect
    // loop needs the client to fall back to a fresh join on its own.
    const c = client();
    c.receive(welcome(2, [entry(2)]));
    expect(decode(c.hello()).body).toMatchObject({ resume: "tok-1" });
    expect(kinds(c.receive(wire("session/deny", { code: "RESUME_EXPIRED" })))).toEqual(["denied"]);
    expect("resume" in decode(c.hello()).body).toBe(false);
  });

  it("any deny ends the attachment: no member, no pose frames, until the next welcome (#315)", () => {
    const c = client();
    c.receive(welcome(2, [entry(2)]));
    expect(c.transform({ position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } })).not.toBeNull();
    c.receive(wire("session/deny", { code: "SESSION_FULL" }));
    expect(c.member()).toBeUndefined();
    expect(c.position()).toBeUndefined();
    expect(c.transform({ position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } })).toBeNull();
    // A deny that is NOT about the token keeps it: the same-authority fast
    // path is still the right door when the socket comes back.
    expect(decode(c.hello()).body).toMatchObject({ resume: "tok-1" });
  });

  it("bye is a frame the shell sends on the way out", () => {
    const frame = decode(client().bye());
    expect(frame).toMatchObject({ type: "session/bye", body: { reason: "leaving" } });
  });
});

describe("the roster is live membership, maintained from join and leave (§6)", () => {
  it("presence/join adds a member; a join for a KNOWN member replaces its entry (a resume, new gen)", () => {
    const c = client();
    c.receive(welcome(1, [entry(0), entry(1)]));
    expect(kinds(c.receive(wire("presence/join", entry(2))))).toEqual(["joined"]);
    expect(c.roster().map((r) => r.member)).toEqual([0, 1, 2]);
    // The same member resumes at gen 1: one entry, the newer generation.
    c.receive(wire("presence/join", entry(2, 1)));
    expect(c.roster().filter((r) => r.member === 2)).toEqual([entry(2, 1)]);
  });

  it("presence/leave at the current gen removes the member and says why", () => {
    const c = client();
    c.receive(welcome(1, [entry(0), entry(1), entry(2, 3)]));
    const events = c.receive(wire("presence/leave", { member: 2, gen: 3, reason: "lost" }));
    expect(events).toEqual([{ kind: "left", member: 2, gen: 3, reason: "lost" }]);
    expect(c.roster().map((r) => r.member)).toEqual([0, 1]);
  });

  it("presence/leave with an OLDER gen than last seen is IGNORED (§9, a MUST)", () => {
    // "a liveness verdict can land AFTER the same member has resumed … an
    // unscoped leave would then drop a live participant from every roster".
    const c = client();
    c.receive(welcome(1, [entry(0), entry(1), entry(2, 3)]));
    const events = c.receive(wire("presence/leave", { member: 2, gen: 2, reason: "lost" }));
    expect(events).toEqual([]);
    expect(c.roster().map((r) => r.member)).toEqual([0, 1, 2]);
    // And the generation is remembered PAST the member's removal: a current
    // leave takes the member out, and a stale one arriving after that is
    // still stale, not a fresh verdict about an unknown member.
    c.receive(wire("presence/leave", { member: 2, gen: 3, reason: "lost" }));
    expect(c.receive(wire("presence/leave", { member: 2, gen: 2, reason: "lost" }))).toEqual([]);
  });
});

describe("the ephemera (§10.7)", () => {
  const pose = { position: { x: 1, y: 2, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };

  it("a transform from another member is an event; the client's own echo is dropped", () => {
    const c = client();
    c.receive(welcome(1, [entry(0), entry(1), entry(2)]));
    expect(c.receive(wire("state/transform", { member: 2, ...pose }))).toEqual([
      { kind: "transform", member: 2, ...pose },
    ]);
    // The authority publishes to ALL, the sender included. A shell that
    // moved its own avatar to its own echo would jitter against itself.
    expect(c.receive(wire("state/transform", { member: 1, ...pose }))).toEqual([]);
  });

  it("transform() is nothing before a welcome, and a state/transform frame after", () => {
    const c = client();
    expect(c.transform(pose)).toBeNull();
    c.receive(welcome(1, [entry(1)]));
    const frame = decode(c.transform(pose)!);
    expect(frame.type).toBe("state/transform");
    expect(frame.body).toEqual(pose);
  });

  it("chat both ways", () => {
    const c = client();
    expect(c.chat("hi")).toBeNull();
    c.receive(welcome(1, [entry(1)]));
    expect(decode(c.chat("hi")!)).toMatchObject({ type: "presence/chat", body: { text: "hi" } });
    expect(c.receive(wire("presence/chat", { member: 2, text: "yo" }))).toEqual([{ kind: "chat", member: 2, text: "yo" }]);
  });

  it("presenting again: the frame names the new tag and avatar, a later hello carries them, and another member's presentation updates its roster entry", () => {
    const c = client({ tag: "Anonymous Kangaroo" });
    expect(c.present({ tag: "Dylan" })).toBeNull();
    c.receive(welcome(1, [entry(1), { ...entry(2), tag: "Bob" } as ReturnType<typeof entry>]));
    expect(decode(c.present({ tag: "Dylan", avatar: "https://avatars.example/dylan.glb" })!)).toMatchObject({
      type: "presence/present",
      body: { tag: "Dylan", avatar: "https://avatars.example/dylan.glb" },
    });
    // A reconnect presents what the member last presented, not what it attached with.
    expect(decode(c.hello()).body).toMatchObject({ tag: "Dylan", avatar: "https://avatars.example/dylan.glb" });
    expect(c.receive(wire("presence/present", { member: 2, tag: "Robert" }))).toEqual([{ kind: "presented", member: 2, tag: "Robert" }]);
    const bob = c.roster().find((e) => e.member === 2)!;
    expect(bob.tag).toBe("Robert");
    expect(bob).not.toHaveProperty("avatar");
  });
});

describe("ordered frames obey §6's gap rule", () => {
  const apply = (epoch: number, seq: number) =>
    wire("op/apply", { epoch, seq, path: "p", intent: { n: seq }, wid: `w${seq}` }, seq);

  it("the very next seq applies; a gap re-fetches; at-or-below is ignored; a higher epoch re-fetches", () => {
    const c = client();
    c.receive(welcome(1, [entry(1)])); // epoch 4, world_seq 10
    expect(kinds(c.receive(apply(4, 11)))).toEqual(["applied"]);
    expect(c.position()).toEqual({ attachedEpoch: 4, localSeq: 11 });
    expect(kinds(c.receive(apply(4, 11)))).toEqual([]); // replay
    expect(kinds(c.receive(apply(4, 9)))).toEqual([]); // stale
    expect(kinds(c.receive(apply(4, 14)))).toEqual(["refetch"]); // gap
    expect(kinds(c.receive(apply(5, 12)))).toEqual(["refetch"]); // epoch bump, no adoption
  });

  it("an ordered frame before any welcome has no position to compare against and is ignored", () => {
    expect(client().receive(apply(4, 11))).toEqual([]);
  });
});

describe("a graceful handoff (design §3.3, #277)", () => {
  it("is told as who takes over, at which epoch and position", () => {
    const c = client();
    c.receive(welcome(1, [entry(1), entry(2)]));
    expect(c.receive(wire("authority/handoff", { to: 2, epoch: 5, world_seq: 10 }))).toEqual([{ kind: "handoff", to: 2, epoch: 5, worldSeq: 10 }]);
  });

  it("voids the resume token: the next hello joins the new authority afresh", () => {
    const c = client();
    c.receive(welcome(1, [entry(1), entry(2)]));
    expect(decode(c.hello()).body["resume"]).toBe("tok-1");
    c.receive(wire("authority/handoff", { to: 2, epoch: 5, world_seq: 10 }));
    expect(decode(c.hello()).body).not.toHaveProperty("resume");
  });

  it("a malformed one is a notice, and names nobody", () => {
    const c = client();
    c.receive(welcome(1, [entry(1)]));
    expect(kinds(c.receive(wire("authority/handoff", { to: "two", epoch: 5, world_seq: 10 })))).toEqual(["notice"]);
  });
});

describe("the wire is hostile-capable from this side too (§7's thinner echo)", () => {
  it("a frame that does not decode is a notice event, never a throw", () => {
    const c = client();
    expect(c.receive("{nope")).toEqual([{ kind: "notice", code: "MALFORMED", detail: "not JSON" }]);
    // An authority's own error/notice is passed through as the same event kind.
    expect(c.receive(wire("error/notice", { code: "RATE_LIMITED", detail: "retry in 33ms" }))).toEqual([
      { kind: "notice", code: "RATE_LIMITED", detail: "retry in 33ms" },
    ]);
  });

  it("a client→authority message arriving at the client is a shape violation, not an event", () => {
    const c = client();
    c.receive(welcome(1, [entry(1)]));
    expect(c.receive(wire("op/submit", { rid: "r", path: "p", intent: {} }))).toEqual([
      { kind: "notice", code: "INVALID_MESSAGE", detail: "op/submit is not an authority message" },
    ]);
  });

  it("everything else in the grammar reaches the shell as a raw frame, so nothing is silently eaten", () => {
    const c = client();
    c.receive(welcome(1, [entry(1)]));
    // An op/accept answers a write this client made; it has no event of its own.
    const events = c.receive(wire("op/accept", { rid: "r1", seq: 3, wid: "w" }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "frame", type: "op/accept" });
  });
});
