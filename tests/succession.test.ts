// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Succession: a claimant taking a session over, and an authority standing
 * down when another claim beats it (design §3.3, §6, §9).
 *
 * The claim algebra decides who wins (elector.test.ts). This file is the part
 * that ACTS on the answer: assumption as one step with all of its
 * consequences, the re-attach window over inherited entries, the obligations
 * of a demoted authority, and the floors a runtime-less successor serves.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeFrame, type Envelope, type MessageType } from "../src/codec.js";
import type { Effect, PublishEffect, SendEffect } from "../src/effects.js";
import type { HostCapabilities, VerifiedPrincipal } from "../src/host.js";
import {
  createAuthority,
  LEASE_SWEEP_TIMER,
  REATTACH_WINDOW_MS,
  REATTACH_WINDOW_TIMER,
  type Assumption,
  type Authority,
} from "../src/authority.js";
import type { RosterEntry } from "../src/roster.js";

function fakeHost() {
  let clock = 1_000;
  let n = 0;
  const capabilities: HostCapabilities = { now: () => clock, nonce: () => `n${(n += 1)}` };
  return {
    capabilities,
    verifyPrincipal: (credential: unknown): VerifiedPrincipal | null =>
      typeof credential === "string" && credential.length > 0
        ? { principal: credential, individuates: !credential.startsWith("shared") }
        : null,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const wire = (type: MessageType, body: Record<string, unknown> = {}): string =>
  encodeFrame({ v: PROTOCOL_VERSION, type, body });
const hello = (credential: string, extra: Record<string, unknown> = {}): string =>
  wire("session/hello", { v: PROTOCOL_VERSION, channels: ["ops"], credential, ...extra });
const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const sent = (effects: readonly Effect[]): SendEffect[] => effects.filter((e): e is SendEffect => e.kind === "send");
const published = (effects: readonly Effect[]): PublishEffect[] =>
  effects.filter((e): e is PublishEffect => e.kind === "publish");

const entry = (member: number, principal: string, individuates: boolean, gen = 1): RosterEntry => ({
  member,
  gen,
  tiebreak: `t${member}`,
  principal,
  individuates,
});

/**
 * The room as Cy last saw it, member 3: the creator, Ann (who held the room
 * and has gone), Bo on a shared credential, Cy, and Dee.
 */
const ROOM: readonly RosterEntry[] = [
  entry(0, "creator", true, 0),
  entry(1, "ann", true, 2),
  entry(2, "shared-bo", false, 1),
  entry(3, "cy", true, 4),
  entry(4, "dee", true, 1),
];

const cyAssumes = (over: Partial<Assumption> = {}): Assumption => ({
  epoch: 8,
  lastSeq: 120,
  own: ROOM[3]!,
  inherited: ROOM,
  departed: 1,
  ...over,
});

/** Cy takes the room over. No co-resident runtime: a peer-mode successor holds none. */
function successor(over: Partial<Assumption> = {}) {
  const host = fakeHost();
  const authority: Authority = createAuthority({
    session: "room-1",
    snapshotFrom: "ops",
    host,
    elects: true,
    assume: cyAssumes(over),
  });
  return { host, authority, started: authority.start() };
}

describe("assumption is one step with all of its consequences (#277 test 12)", () => {
  it("announces the claim first, drops what it cannot hold, and arms the re-attach window, as one trace", () => {
    const { host, started } = successor();
    expect(started).toEqual([
      // The announcement: rank is the member id, the chain continues from its replica.
      { kind: "publish", frame: { v: PROTOCOL_VERSION, type: "authority/claim", body: { epoch: 8, rank: 3, tiebreak: "t3", last_seq: 120 } } },
      // The authority the verdict was about has left.
      { kind: "publish", frame: { v: PROTOCOL_VERSION, type: "presence/leave", body: { member: 1, gen: 2, reason: "lost" } } },
      // A shared-credential entry cannot be redeemed by its holder, so it is dropped, not reserved.
      { kind: "publish", frame: { v: PROTOCOL_VERSION, type: "presence/leave", body: { member: 2, gen: 1, reason: "lost" } } },
      { kind: "setTimer", name: REATTACH_WINDOW_TIMER, atMs: host.now() + REATTACH_WINDOW_MS },
      { kind: "setTimer", name: LEASE_SWEEP_TIMER, atMs: host.now() + 1_000 },
    ]);
  });

  it("holds its own entry live, and the individuating ones as reservations nobody is told about", () => {
    const { authority } = successor();
    // Live membership is the claimant alone: reservations are "not broadcast as present".
    expect(authority.roster().map((e) => e.member)).toEqual([3]);
    // A fresh joiner gets an id above every id observed, and a welcome roster without reservations.
    const joined = frames(authority.deliver("eve", hello("eve")));
    const welcome = joined.find((f) => f.type === "session/welcome")!;
    expect(welcome.body["member"]).toBe(5);
    expect((welcome.body["roster"] as RosterEntry[]).map((e) => e.member)).toEqual([3, 5]);
    expect(welcome.body["epoch"]).toBe(8);
    expect(welcome.body["world_seq"]).toBe(120);
  });

  it("re-seats a returning member on its own claim, at a new generation, and says so", () => {
    const { authority } = successor();
    const back = frames(authority.deliver("dee-again", hello("dee", { member: 4 })));
    const welcome = back.find((f) => f.type === "session/welcome")!;
    expect(welcome.body["member"]).toBe(4);
    expect(welcome.body["gen"]).toBe(2);
    expect(back.find((f) => f.type === "presence/join")?.body).toMatchObject({ member: 4, gen: 2, principal: "dee" });
    expect(authority.roster().map((e) => e.member)).toEqual([3, 4]);
  });

  it("voids every resume token: one the old authority minted is expired here", () => {
    const { authority } = successor();
    const answer = frames(authority.deliver("dee-again", hello("dee", { resume: "minted-by-ann" })));
    expect(answer).toEqual([{ v: PROTOCOL_VERSION, type: "session/deny", body: { code: "RESUME_EXPIRED" } }]);
  });

  it("holds no lease from the dead epoch: a returning holder's re-take is granted at once", () => {
    const { authority } = successor();
    authority.deliver("dee-again", hello("dee", { member: 4 }));
    const answer = frames(authority.deliver("dee-again", wire("lease/take", { rid: "r1", path: "entities/door" })));
    expect(answer.map((f) => f.type)).toEqual(["lease/grant"]);
  });

  it("on the handoff path too: the named successor assumes at the handoff's epoch and announces it", () => {
    // The departing authority's own word, as `Authority.handOff` produces it.
    const departing = createAuthority({ session: "room-1", snapshotFrom: "ops", host: fakeHost(), epoch: 7, worldSeq: 120 });
    departing.deliver("cy", hello("cy"));
    const { to, effects } = departing.handOff();
    const handoff = frames(effects)[0]!.body as { to: number; epoch: number; world_seq: number };
    const own = departing.roster().find((e) => e.member === to)!;
    const next = createAuthority({
      session: "room-1",
      snapshotFrom: "ops",
      host: fakeHost(),
      elects: true,
      assume: { epoch: handoff.epoch, lastSeq: handoff.world_seq, own, inherited: departing.roster(), departed: 0 },
    });
    const claim = frames(next.start())[0]!;
    expect(claim).toEqual({ v: PROTOCOL_VERSION, type: "authority/claim", body: { epoch: 8, rank: own.member, tiebreak: own.tiebreak, last_seq: 120 } });
  });
});

describe("the re-attach window (#277 test 13)", () => {
  it("thirty seconds on, every entry still reserved leaves, once, as lost", () => {
    const { host, authority } = successor();
    host.advance(REATTACH_WINDOW_MS);
    const closed = frames(authority.timer(REATTACH_WINDOW_TIMER));
    expect(closed).toEqual([
      { v: PROTOCOL_VERSION, type: "presence/leave", body: { member: 0, gen: 0, reason: "lost" } },
      { v: PROTOCOL_VERSION, type: "presence/leave", body: { member: 4, gen: 1, reason: "lost" } },
    ]);
    // Closed means closed: a second firing says nothing.
    expect(authority.timer(REATTACH_WINDOW_TIMER)).toEqual([]);
  });

  it("a member that came back in time is not among them, and one that comes back later joins fresh", () => {
    const { host, authority } = successor();
    authority.deliver("dee-again", hello("dee", { member: 4 }));
    host.advance(REATTACH_WINDOW_MS);
    expect(frames(authority.timer(REATTACH_WINDOW_TIMER)).map((f) => f.body["member"])).toEqual([0]);
    const late = frames(authority.deliver("creator-again", hello("creator")));
    expect(late.find((f) => f.type === "session/welcome")?.body["member"]).toBe(5);
  });
});

const claimFrame = (epoch: number, rank: number, tiebreak: string, last_seq = 118): string =>
  wire("authority/claim", { epoch, rank, tiebreak, last_seq });

describe("reacting to a claim, at an authority that elects (#277 tests 6-9 at the authority)", () => {
  it("a claim below the epoch it holds is ignored", () => {
    const { authority } = successor();
    expect(authority.deliver("peer-0", claimFrame(7, 0, "t0"))).toEqual([]);
    expect(authority.demotedTo()).toBeUndefined();
  });

  it("a weaker claim at its own epoch is answered with its own, point to point, and changes nothing", () => {
    const { authority } = successor();
    const answer = authority.deliver("peer-5", claimFrame(8, 5, "t5"));
    expect(sent(answer)).toEqual([
      { kind: "send", to: "peer-5", frame: { v: PROTOCOL_VERSION, type: "authority/claim", body: { epoch: 8, rank: 3, tiebreak: "t3", last_seq: 120 } } },
    ]);
    expect(authority.demotedTo()).toBeUndefined();
  });

  it("an exact tie draws a fresh tiebreak and claims again at the same epoch and rank", () => {
    const { authority } = successor();
    const answer = frames(authority.deliver("peer-3", claimFrame(8, 3, "t3")));
    const claims = answer.filter((f) => f.type === "authority/claim").map((f) => f.body);
    expect(claims.length).toBeGreaterThan(0);
    for (const claim of claims) {
      expect(claim).toMatchObject({ epoch: 8, rank: 3, last_seq: 120 });
      expect(claim["tiebreak"]).not.toBe("t3");
    }
    expect(authority.standing().tiebreak).not.toBe("t3");
  });

  it("a stronger claim, and the uncovered row (a higher epoch from a higher rank), both demote", () => {
    for (const stronger of [claimFrame(8, 2, "t2"), claimFrame(9, 99, "t99")]) {
      const { authority } = successor();
      authority.deliver(`peer`, stronger);
      expect(authority.demotedTo()).toBeDefined();
    }
  });

  it("a claim with a malformed body is a notice, never a verdict", () => {
    const { authority } = successor();
    const answer = frames(authority.deliver("peer", wire("authority/claim", { epoch: "8", rank: 1 })));
    expect(answer.map((f) => [f.type, f.body["code"]])).toEqual([["error/notice", "INVALID_MESSAGE"]]);
    expect(authority.demotedTo()).toBeUndefined();
  });
});

describe("demotion obligations, per request kind (#277 test 14)", () => {
  const WINNER = { epoch: 8, rank: 2, tiebreak: "t2", last_seq: 118 };

  function demoted() {
    const made = successor();
    made.authority.deliver("dee-socket", hello("dee", { member: 4 }));
    const forwarded = made.authority.deliver("peer-2", claimFrame(8, 2, "t2"));
    return { ...made, forwarded };
  }

  it("forwards the winning claim, unsolicited, to every peer still attached", () => {
    const { forwarded, authority } = demoted();
    expect(published(forwarded).map((e) => e.frame)).toEqual([
      { v: PROTOCOL_VERSION, type: "authority/claim", body: WINNER },
    ]);
    expect(authority.demotedTo()).toEqual(WINNER);
  });

  it("answers each request kind with that kind's own reject, carrying NOT_AUTHORITY and the winner", () => {
    const { authority } = demoted();
    const ask = (frame: string) => frames(authority.deliver("dee-socket", frame));
    expect(ask(wire("op/submit", { rid: "o1", path: "entities/a", intent: {} }))).toEqual([
      { v: PROTOCOL_VERSION, type: "op/reject", body: { rid: "o1", code: "NOT_AUTHORITY", claim: WINNER } },
    ]);
    expect(ask(wire("lease/take", { rid: "l1", path: "entities/a" }))).toEqual([
      { v: PROTOCOL_VERSION, type: "lease/deny", body: { rid: "l1", code: "NOT_AUTHORITY", claim: WINNER } },
    ]);
    expect(ask(wire("lease/refresh", { rid: "l2", token: "x" }))).toEqual([
      { v: PROTOCOL_VERSION, type: "lease/deny", body: { rid: "l2", code: "NOT_AUTHORITY", claim: WINNER } },
    ]);
    expect(ask(wire("checkpoint/propose", { rid: "c1", based_on: { epoch: 8, seq: 120 }, state_ref: "s" }))).toEqual([
      {
        v: PROTOCOL_VERSION,
        type: "checkpoint/reject",
        body: { rid: "c1", code: "NOT_AUTHORITY", actual: { epoch: 8, seq: 120 }, claim: WINNER },
      },
    ]);
    expect(ask(wire("snapshot/request", { rid: "s1" }))).toEqual([
      { v: PROTOCOL_VERSION, type: "snapshot/reject", body: { rid: "s1", code: "NOT_AUTHORITY", claim: WINNER } },
    ]);
    // A release needs no answer: the lease lapsed with the epoch.
    expect(ask(wire("lease/release", { rid: "l3", token: "x" }))).toEqual([]);
  });

  it("denies a new hello with the winner, so the attacher goes to the real authority", () => {
    const { authority } = demoted();
    expect(frames(authority.deliver("someone", hello("eve")))).toEqual([
      { v: PROTOCOL_VERSION, type: "session/deny", body: { code: "NOT_AUTHORITY", claim: WINNER } },
    ]);
  });

  it("a still stronger claim after demotion replaces the winner and is forwarded too; a weaker one is not", () => {
    const { authority } = demoted();
    expect(published(authority.deliver("peer-x", claimFrame(8, 5, "t5")))).toEqual([]);
    const stronger = { epoch: 9, rank: 6, tiebreak: "t6", last_seq: 130 };
    expect(published(authority.deliver("peer-6", claimFrame(9, 6, "t6", 130))).map((e) => e.frame.body)).toEqual([stronger]);
    expect(authority.demotedTo()).toEqual(stronger);
  });
});

describe("a runtime-less successor serves the sentinel for its floors (#277 test 15)", () => {
  it("refuses an absence assertion quoting the floor its old authority served, with retention_floor \"none\"", () => {
    // Cy's replica last read a retention floor of 40 from Ann. A successor holding no runtime cannot answer about
    // absence at all, so the floor it reports is the sentinel, not the 40 it inherited.
    const { authority } = successor();
    authority.deliver("dee-socket", hello("dee", { member: 4 }));
    const answer = frames(authority.deliver("dee-socket", wire("op/submit", { rid: "o1", path: "entities/a", intent: {}, if_absent: 40 })));
    expect(answer).toHaveLength(1);
    expect(answer[0]!.type).toBe("op/reject");
    expect(answer[0]!.body["conflict"]).toMatchObject({ retention_floor: "none" });
  });

  it("serves its snapshot with \"none\" for both floors, though the snapshot its replica came from carried numbers", () => {
    // Cy read Ann's snapshot with a tombstone floor of 45 and a retention floor of 40, and kept its stamps and window.
    const replica = {
      paths: { "entities/a": { seq: 100, wid: "w100", intent: { x: 1 } } },
      committed: [{ epoch: 7, world_seq: 90, state_ref: "s90" }],
    };
    const { authority } = successor({ replica });
    authority.deliver("dee-socket", hello("dee", { member: 4 }));
    const parts = frames(authority.deliver("dee-socket", wire("snapshot/request", { rid: "s1" })));
    expect(parts).toHaveLength(1);
    expect(parts[0]!.type).toBe("snapshot/data");
    expect(parts[0]!.body).toMatchObject({
      rid: "s1",
      world_seq: 120,
      part: 0,
      of: 1,
      committed: replica.committed,
      tombstone_floor: "none",
      retention_floor: "none",
    });
    expect(JSON.parse(parts[0]!.body["body"] as string)).toEqual({ paths: replica.paths });
  });
});
