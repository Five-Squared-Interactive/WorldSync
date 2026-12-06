// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The writer: the half of a client that submits ops and keeps account of
 * them across authority changes.
 *
 * It holds three sets, and the rules pinned here are the ones the design
 * states over each:
 * - the committed WINDOW, the checkpoints the current chain accepted. It is
 *   replaced on adoption and by every snapshot, never merged (§9).
 * - the PARKED set, unacked submissions held while there is no authority.
 *   Capped; a drop rolls the op back at once, and a READ_ONLY refusal
 *   rolls back the whole set and stops submitting (§7, §5).
 * - the TRACKED set, accepted ops and checkpoints whose survival a later
 *   authority may not share. Every adoption and every observed epoch bump
 *   marks all of it unconfirmed (§3.3).
 *
 * Driven through a real client, so every frame here is one a client
 * actually decodes.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type MessageType } from "../src/codec.js";
import { createClient } from "../src/client.js";
import {
  PARKED_OP_CAP,
  PARKED_OP_DROPPED,
  TRACKED_ITEM_CAP,
  createWriter,
  type WriterEvent,
  type WriterOptions,
} from "../src/writer.js";

const wire = (type: MessageType, body: Record<string, unknown> = {}): string =>
  encodeFrame({ v: PROTOCOL_VERSION, type, body });

const welcome = (epoch: number, worldSeq = 0): string =>
  wire("session/welcome", {
    session: "room-1",
    member: 2,
    gen: 0,
    tiebreak: "t2",
    epoch,
    world_seq: worldSeq,
    channels: ["ops"],
    roster: [{ member: 2, gen: 0, tiebreak: "t2", principal: "p2", individuates: true }],
    snapshot_from: "ops",
    resume: `r${epoch}`,
  });

const accept = (epoch: number, worldSeq: number, stateRef: string) => ({ epoch, world_seq: worldSeq, state_ref: stateRef });

/** A writer behind a real client: `feed` decodes a frame as the client would and hands the writer what it emitted. */
function room(options: WriterOptions = {}) {
  const client = createClient({ credential: "bo" });
  const writer = createWriter(options);
  const feed = (text: string): WriterEvent[] => client.receive(text).flatMap((event) => writer.observe(event));
  return { client, writer, feed };
}

const bodyOf = (frame: string | null): Record<string, unknown> => {
  if (frame === null) throw new Error("expected a frame");
  const decoded = decodeFrame(frame);
  if (!decoded.ok) throw new Error(`the writer emitted a frame the codec refuses: ${decoded.code}`);
  expect(decoded.envelope.type).toBe("op/submit");
  return decoded.envelope.body;
};

describe("submitting", () => {
  it("sends an op as op/submit while attached, and tracks it once accepted", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    const sent = writer.submit({ path: "entities/door", intent: { open: true }, if_match: 7 });
    expect(bodyOf(sent.frame)).toEqual({ rid: sent.rid, path: "entities/door", intent: { open: true }, if_match: 7 });
    expect(writer.tracked()).toEqual([]);

    const events = feed(wire("op/accept", { rid: sent.rid, seq: 12, wid: "w-12" }));
    expect(events).toEqual([{ kind: "accepted", rid: sent.rid, seq: 12, wid: "w-12" }]);
    expect(writer.tracked()).toEqual([{ kind: "op", rid: sent.rid, path: "entities/door", seq: 12, wid: "w-12", confirmed: true }]);
  });

  it("parks what it submits with no authority, and re-submits it in park order once attached", () => {
    const { writer, feed } = room();
    const a = writer.submit({ path: "entities/a", intent: 1 });
    const b = writer.submit({ path: "entities/b", intent: 2, if_absent: 40 });
    expect(a.frame).toBeNull();
    expect(b.frame).toBeNull();
    expect(writer.parked()).toEqual([a.rid, b.rid]);
    expect(writer.resubmit()).toEqual([]);

    feed(welcome(4));
    const frames = writer.resubmit();
    expect(frames.map((frame) => bodyOf(frame)["rid"])).toEqual([a.rid, b.rid]);
    // A parked replay carries the precondition it was submitted with, unchanged.
    expect(bodyOf(frames[1] ?? null)["if_absent"]).toBe(40);
    expect(writer.parked()).toEqual([]);
  });

  it("parks what was in flight when the authority is lost, and sends it again after the next welcome", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    const a = writer.submit({ path: "entities/a", intent: 1 });
    writer.lost();
    expect(writer.parked()).toEqual([a.rid]);
    feed(welcome(5));
    expect(writer.resubmit().map((frame) => bodyOf(frame)["rid"])).toEqual([a.rid]);
  });

  it("parks on a NOT_AUTHORITY refusal, which says to ask someone else", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    const a = writer.submit({ path: "entities/a", intent: 1 });
    const claim = { epoch: 5, rank: 1, tiebreak: "t1", last_seq: 9 };
    const events = feed(wire("op/reject", { rid: a.rid, code: "NOT_AUTHORITY", claim }));
    expect(events[0]).toMatchObject({ kind: "rejected", rid: a.rid, code: "NOT_AUTHORITY" });
    expect(events.some((event) => event.kind === "rolledBack")).toBe(false);
    expect(writer.parked()).toEqual([a.rid]);
  });

  it("forgets an op the authority refused for any other reason, and never tracks it", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    const a = writer.submit({ path: "entities/a", intent: 1, if_match: 3 });
    const conflict = { expected_seq: 3, actual_seq: 8, retention_floor: 0, actual_state: "live" };
    expect(feed(wire("op/reject", { rid: a.rid, code: "CONFLICT", conflict }))[0]).toMatchObject({ kind: "rejected", code: "CONFLICT" });
    expect(writer.parked()).toEqual([]);
    expect(feed(wire("op/accept", { rid: a.rid, seq: 9, wid: "w-9" }))).toEqual([]);
    expect(writer.tracked()).toEqual([]);
  });
});

describe("the committed window is replaced, never merged", () => {
  it("after adoption, a dead-fork checkpoint/accept held beforehand is absent from the window", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    feed(wire("checkpoint/accept", accept(4, 10, "fork-a")));
    expect(writer.window()).toEqual([{ epoch: 4, worldSeq: 10, stateRef: "fork-a" }]);

    // The authority that sent it is deposed; the winner's chain never committed fork-a.
    feed(welcome(5, 10));
    expect(writer.window()).toEqual([]);
    feed(wire("snapshot/data", {
      rid: "s1",
      world_seq: 11,
      part: 0,
      of: 1,
      committed: [accept(4, 10, "fork-b"), accept(4, 6, "base")],
      tombstone_floor: 0,
      retention_floor: 0,
      body: {},
    }));
    expect(writer.window()).toEqual([
      { epoch: 4, worldSeq: 10, stateRef: "fork-b" },
      { epoch: 4, worldSeq: 6, stateRef: "base" },
    ]);
    // Same epoch and seq as the winner's, so only the state_ref tells them apart: still unconfirmed.
    expect(writer.tracked()).toEqual([{ kind: "checkpoint", accept: { epoch: 4, worldSeq: 10, stateRef: "fork-a" }, confirmed: false }]);
  });

  it("a snapshot from the same authority replaces the window too, and confirms what it still names", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    feed(wire("checkpoint/accept", accept(4, 6, "base")));
    feed(wire("checkpoint/accept", accept(4, 10, "next")));
    expect(writer.window().map((c) => c.stateRef)).toEqual(["next", "base"]);

    // A re-fetch from the authority still attached: no welcome in between, so only the snapshot can replace.
    feed(wire("snapshot/data", {
      rid: "s1", world_seq: 10, part: 0, of: 1, committed: [accept(4, 6, "base")], tombstone_floor: 0, retention_floor: 0, body: {},
    }));
    expect(writer.window().map((c) => c.stateRef)).toEqual(["base"]);
    expect(writer.tracked()).toEqual([
      { kind: "checkpoint", accept: { epoch: 4, worldSeq: 6, stateRef: "base" }, confirmed: true },
      { kind: "checkpoint", accept: { epoch: 4, worldSeq: 10, stateRef: "next" }, confirmed: false },
    ]);
  });
});

describe("parked ops", () => {
  it("one over the cap of 256 drops the oldest, rolls it back, notices it, and never lets it reach the tracked set", () => {
    expect(PARKED_OP_CAP).toBe(256);
    const { writer, feed } = room();
    const rids: string[] = [];
    for (let i = 0; i < PARKED_OP_CAP; i++) {
      const submitted = writer.submit({ path: `entities/e${i}`, intent: i });
      expect(submitted.events).toEqual([]);
      rids.push(submitted.rid);
    }
    const over = writer.submit({ path: "entities/over", intent: "over" });
    expect(over.events).toEqual([
      { kind: "rolledBack", rid: rids[0], path: "entities/e0", reason: "dropped" },
      { kind: "notice", code: PARKED_OP_DROPPED, detail: "entities/e0" },
    ]);
    expect(writer.parked()).toHaveLength(PARKED_OP_CAP);
    expect(writer.parked()[0]).toBe(rids[1]);

    feed(welcome(4));
    const resent = writer.resubmit().map((frame) => bodyOf(frame)["rid"]);
    expect(resent).not.toContain(rids[0]);
    expect(resent).toHaveLength(PARKED_OP_CAP);
    // An accept naming the dropped op cannot be one this writer is waiting for.
    expect(feed(wire("op/accept", { rid: rids[0], seq: 3, wid: "w-3" }))).toEqual([]);
    expect(writer.tracked()).toEqual([]);
  });

  it("the cap counts what was in flight when the authority was lost", () => {
    const { writer } = room({ parkCap: 2 });
    writer.observe({ kind: "welcomed", session: "s", member: 2, epoch: 4, worldSeq: 0, snapshotFrom: "ops", roster: [] });
    const a = writer.submit({ path: "entities/a", intent: 1 });
    writer.submit({ path: "entities/b", intent: 2 });
    writer.submit({ path: "entities/c", intent: 3 });
    expect(writer.parked()).toEqual([]);
    expect(writer.lost()).toEqual([
      { kind: "rolledBack", rid: a.rid, path: "entities/a", reason: "dropped" },
      { kind: "notice", code: PARKED_OP_DROPPED, detail: "entities/a" },
    ]);
    expect(writer.parked()).toHaveLength(2);
  });

  it("a READ_ONLY refusal rolls back the whole remaining set and stops submitting, with no retry", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    writer.lost();
    const a = writer.submit({ path: "entities/a", intent: 1 });
    const b = writer.submit({ path: "entities/b", intent: 2 });
    const c = writer.submit({ path: "entities/c", intent: 3 });

    // The session converted: the authority that took it holds no runtime and takes no writes.
    feed(welcome(5));
    expect(writer.resubmit()).toHaveLength(3);
    const events = feed(wire("op/reject", { rid: a.rid, code: "READ_ONLY" }));
    expect(events).toEqual([
      { kind: "rejected", rid: a.rid, code: "READ_ONLY", body: { rid: a.rid, code: "READ_ONLY" } },
      { kind: "rolledBack", rid: b.rid, path: "entities/b", reason: "read-only" },
      { kind: "rolledBack", rid: c.rid, path: "entities/c", reason: "read-only" },
    ]);
    expect(writer.parked()).toEqual([]);
    expect(writer.writable()).toBe(false);

    // Stopped, not backing off: nothing goes out again against this authority, however it is asked.
    const later = writer.submit({ path: "entities/d", intent: 4 });
    expect(later.frame).toBeNull();
    expect(later.events).toEqual([{ kind: "rolledBack", rid: later.rid, path: "entities/d", reason: "read-only" }]);
    expect(writer.parked()).toEqual([]);
    expect(writer.resubmit()).toEqual([]);
    feed(welcome(5));
    expect(writer.writable()).toBe(false);
    // An authority holding a runtime may take the session at the next epoch, and writes may resume there.
    feed(welcome(6));
    expect(writer.writable()).toBe(true);
  });
});

describe("re-arm on any bump", () => {
  const trackTwo = () => {
    const r = room();
    r.feed(welcome(4));
    const op = r.writer.submit({ path: "entities/a", intent: 1 });
    r.feed(wire("op/accept", { rid: op.rid, seq: 5, wid: "w-5" }));
    r.feed(wire("checkpoint/accept", accept(4, 5, "s5")));
    expect(r.writer.tracked().every((item) => item.confirmed)).toBe(true);
    return r;
  };

  it("an observed epoch bump with no adoption and no re-attach marks every tracked item unconfirmed", () => {
    const { writer, feed } = trackTwo();
    const events = feed(wire("authority/claim", { epoch: 5, rank: 1, tiebreak: "t1", last_seq: 5 }));
    const unconfirmed = events.find((event) => event.kind === "unconfirmed");
    expect(unconfirmed).toEqual({ kind: "unconfirmed", items: writer.tracked() });
    expect(writer.tracked()).toHaveLength(2);
    expect(writer.tracked().every((item) => !item.confirmed)).toBe(true);
  });

  it("a handoff is a bump too", () => {
    const { writer, feed } = trackTwo();
    feed(wire("authority/handoff", { to: 1, epoch: 5, world_seq: 5 }));
    expect(writer.tracked().every((item) => !item.confirmed)).toBe(true);
  });

  it("a claim at the epoch already held is not a bump", () => {
    const { writer, feed } = trackTwo();
    expect(feed(wire("authority/claim", { epoch: 4, rank: 1, tiebreak: "t1", last_seq: 5 }))).toEqual([]);
    expect(writer.tracked().every((item) => item.confirmed)).toBe(true);
  });

  it("adoption re-arms, and an item verified since is re-armed by the next bump", () => {
    const { writer, feed } = trackTwo();
    feed(welcome(5, 5));
    expect(writer.tracked().every((item) => !item.confirmed)).toBe(true);
    feed(wire("snapshot/data", {
      rid: "s1", world_seq: 5, part: 0, of: 1, committed: [accept(4, 5, "s5")], tombstone_floor: 0, retention_floor: 0, body: {},
    }));
    expect(writer.tracked().find((item) => item.kind === "checkpoint")?.confirmed).toBe(true);
    // Verified once is not durable: still tracked, and the next bump re-arms it.
    feed(wire("authority/claim", { epoch: 6, rank: 1, tiebreak: "t1", last_seq: 5 }));
    expect(writer.tracked()).toHaveLength(2);
    expect(writer.tracked().every((item) => !item.confirmed)).toBe(true);
  });

  it("past 1024 tracked items the oldest is dropped, and the drop is surfaced, never a rollback", () => {
    expect(TRACKED_ITEM_CAP).toBe(1024);
    const { writer, feed } = room();
    feed(welcome(4));
    let last: WriterEvent[] = [];
    let first = "";
    for (let i = 0; i <= TRACKED_ITEM_CAP; i++) {
      const op = writer.submit({ path: `entities/e${i}`, intent: i });
      if (i === 0) first = op.rid;
      last = feed(wire("op/accept", { rid: op.rid, seq: i + 1, wid: `w-${i + 1}` }));
    }
    expect(last).toContainEqual({
      kind: "untracked",
      item: { kind: "op", rid: first, path: "entities/e0", seq: 1, wid: "w-1", confirmed: true },
    });
    expect(last.some((event) => event.kind === "rolledBack")).toBe(false);
    expect(writer.tracked()).toHaveLength(TRACKED_ITEM_CAP);
  });
});

describe("the snapshot: reassembled, and the survived axis for ops", () => {
  /** A snapshot's body split across two parts, as an authority over the frame cap would send it. */
  const snapshotParts = (rid: string, paths: Record<string, unknown>, extra: Record<string, unknown> = {}): string[] => {
    const text = JSON.stringify({ paths });
    const cut = Math.floor(text.length / 2);
    return [text.slice(0, cut), text.slice(cut)].map((body, part) =>
      wire("snapshot/data", {
        rid, world_seq: 9, part, of: 2, committed: [], tombstone_floor: 45, retention_floor: 40, body, ...extra,
      }),
    );
  };

  it("confirms a tracked op only when the last write at its path is the wid its ack named", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    const kept = writer.submit({ path: "entities/a", intent: 1 });
    feed(wire("op/accept", { rid: kept.rid, seq: 5, wid: "w-a" }));
    const displaced = writer.submit({ path: "entities/b", intent: 2 });
    feed(wire("op/accept", { rid: displaced.rid, seq: 6, wid: "w-b" }));

    feed(welcome(5, 9));
    const [first, second] = snapshotParts("s1", {
      "entities/a": { seq: 5, wid: "w-a", intent: 1 },
      // Same seq on another fork, another write: only the wid tells.
      "entities/b": { seq: 6, wid: "w-other", intent: 3 },
    });
    feed(first!);
    // Half a snapshot answers nothing.
    expect(writer.tracked().every((item) => !item.confirmed)).toBe(true);
    feed(second!);
    expect(writer.tracked().map((item) => item.confirmed)).toEqual([true, false]);
  });

  it("adoption replaces the floors too: none held until the new authority's snapshot says", () => {
    const { writer, feed } = room();
    feed(welcome(4));
    expect(writer.floors()).toBeUndefined();
    snapshotParts("s1", {}).forEach((part) => feed(part));
    expect(writer.floors()).toEqual({ tombstone: 45, retention: 40 });
    feed(welcome(5, 9));
    expect(writer.floors()).toBeUndefined();
    snapshotParts("s2", {}, { tombstone_floor: "none", retention_floor: "none" }).forEach((part) => feed(part));
    expect(writer.floors()).toEqual({ tombstone: "none", retention: "none" });
  });

  it("keeps a replica: the snapshot's stamps, every op applied after it, and the window, ready to assume with", () => {
    const { writer, feed } = room();
    feed(welcome(4, 9));
    snapshotParts("s1", { "entities/a": { seq: 5, wid: "w-a", intent: 1 } }, { committed: [accept(4, 5, "s5")] }).forEach((part) => feed(part));
    feed(wire("op/apply", { epoch: 4, seq: 10, path: "entities/b", intent: { b: true }, wid: "w-b" }));
    expect(writer.replica()).toEqual({
      paths: {
        "entities/a": { seq: 5, wid: "w-a", intent: 1 },
        "entities/b": { seq: 10, wid: "w-b", intent: { b: true } },
      },
      committed: [{ epoch: 4, world_seq: 5, state_ref: "s5" }],
    });
    // Adoption empties it until the new snapshot arrives: a replica is what the surviving chain published.
    feed(welcome(5, 10));
    expect(writer.replica()).toEqual({ paths: {}, committed: [] });
  });
});
