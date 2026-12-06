// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The checkpointer: `If-Match` on the pair, and the committed window.
 *
 * Tier 1, §4.5: "Durable state advances by **checkpoints**: a client proposes
 * a checkpoint carrying the version identifier of the state it built on
 * (`If-Match` discipline); the authority accepts it and bumps the version, or
 * rejects it with a defined stale-version error and the current version, and
 * the proposer refetches and retries."
 *
 * §10.4 gives the predicate exactly, and it is equality on a PAIR:
 *
 *   W->>A: checkpoint/propose { rid, based_on: { epoch, seq }, state_ref }
 *   alt based_on == the current (epoch, world_seq)
 *     A-->>P: checkpoint/accept { epoch, world_seq, state_ref }
 *   else stale — or based on a dead fork's epoch
 *     A-->>W: checkpoint/reject { rid, code: CONFLICT, actual: { epoch, seq } }
 *     W->>W: re-read at actual, reapply intent
 *     W->>A: checkpoint/propose (retry)
 *   end
 *
 * The epoch is in `based_on` for a reason §9 states: "bare seqs can collide
 * across a fork (a claimant continues from ITS `last_seq`), and a
 * divergent-state checkpoint must be rejectable". So the comparison is never
 * seq-only and never `>=`.
 *
 * Two declared shape identities constrain this module (§9):
 * `checkpoint/reject.actual` **is** `checkpoint/propose.based_on` — "§10.4's
 * retry loop feeds the first straight into the second, so a field added to one
 * and not the other leaves the rejection unable to supply what the retry
 * needs" — and `snapshot/data.committed` **is** `checkpoint/accept`, because
 * the window "is a set of past accepts, tested by pure membership".
 *
 * This module is pure arbitration. The proposer in §10.4 is the writer that
 * already holds the state; the authority decides and announces. Nothing here
 * persists anything, which is why no new seam appears for it.
 */
import { describe, expect, it } from "vitest";
import type { Envelope } from "../src/codec.js";
import type { Effect, SendEffect } from "../src/effects.js";
import { COMMITTED_WINDOW, createCheckpointer, type Checkpointer } from "../src/checkpointer.js";

const WRITER = 3;

function at(epoch: number, seq: number) {
  const position = { epoch, seq };
  const checkpointer = createCheckpointer({ position: () => position });
  return {
    checkpointer,
    move: (e: number, s: number) => {
      position.epoch = e;
      position.seq = s;
    },
  };
}

const propose = (c: Checkpointer, over: Record<string, unknown> = {}) =>
  c.propose(WRITER, { rid: "r1", based_on: { epoch: 4, seq: 101 }, state_ref: "sha256:abc", ...over });

const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const types = (effects: readonly Effect[]) => frames(effects).map((f) => f.type);
const bodyOf = (effects: readonly Effect[], type: string) =>
  frames(effects).find((f) => f.type === type)?.body as Record<string, unknown>;
const sentTo = (effects: readonly Effect[]) => effects.filter((e): e is SendEffect => e.kind === "send").map((e) => e.to);

describe("a checkpoint that matches (#124)", () => {
  it("accepts, and broadcasts to EVERYONE rather than to the proposer", () => {
    // §9's direction column says `checkpoint/accept` is authority → all. Every
    // participant maintains the committed window from these, which is how a
    // future claimant can serve one (§6).
    const out = propose(at(4, 101).checkpointer);
    expect(types(out)).toEqual(["checkpoint/accept"]);
    expect(out[0]!.kind).toBe("publish");
    expect(sentTo(out)).toEqual([]);
  });

  it("carries exactly §9's three fields, and echoes the proposer's state_ref", () => {
    // "the epoch pair plus the proposer's `state_ref` echoed back: a bare
    // `world_seq` is the colliding quantity `based_on` carries an epoch to
    // avoid, and across two SAME-epoch forks only the content identity
    // (`state_ref`) distinguishes which chain committed what".
    const accept = bodyOf(propose(at(4, 101).checkpointer), "checkpoint/accept");
    expect(Object.keys(accept).sort()).toEqual(["epoch", "state_ref", "world_seq"]);
    expect(accept).toEqual({ epoch: 4, world_seq: 101, state_ref: "sha256:abc" });
  });

  it("carries NO rid, so a proposer matches its own accept by state_ref", () => {
    // Not stated anywhere; it follows from the bodies. §9 gives the accept as
    // authority → all with no correlator, and the proposer is one of the all.
    expect("rid" in bodyOf(propose(at(4, 101).checkpointer), "checkpoint/accept")).toBe(false);
  });

  it("does not move the world counter", () => {
    // Tier 1 §4.5 says the authority "bumps the version"; §10.4's guard is
    // `based_on == the current (epoch, world_seq)`. If an accept advanced the
    // counter, the very next proposal built on the state just committed would
    // be stale against a counter that moved for a reason no op caused, and
    // §10.4's retry loop would never converge. The counter advances through
    // ordered ops and nothing else (§6: it is "the same single counter").
    const h = at(4, 101);
    propose(h.checkpointer);
    expect(bodyOf(propose(h.checkpointer), "checkpoint/accept")["world_seq"]).toBe(101);
  });
});

describe("a checkpoint that does not match (#124)", () => {
  it("rejects a stale seq with CONFLICT and the ACTUAL position", () => {
    const out = propose(at(4, 140).checkpointer);
    expect(types(out)).toEqual(["checkpoint/reject"]);
    expect(bodyOf(out, "checkpoint/reject")).toEqual({
      rid: "r1",
      code: "CONFLICT",
      actual: { epoch: 4, seq: 140 },
    });
  });

  it("rejects privately, to the proposer alone", () => {
    // A failed proposal is nobody else's business, and broadcasting it would
    // tell every participant which writer is behind.
    const out = propose(at(4, 140).checkpointer);
    expect(sentTo(out)).toEqual([String(WRITER)]);
  });

  it("rejects a DEAD FORK's epoch even when the seq lines up exactly", () => {
    // The reason the epoch is in `based_on` at all: "a proposal based on the
    // dead fork's `(e, 101)` is rejected even when the new chain has also
    // reached seq 101".
    const out = propose(at(5, 101).checkpointer);
    expect(bodyOf(out, "checkpoint/reject")["code"]).toBe("CONFLICT");
    expect(bodyOf(out, "checkpoint/reject")["actual"]).toEqual({ epoch: 5, seq: 101 });
  });

  it("rejects a proposal from AHEAD of the authority, not only from behind", () => {
    // Equality on the pair, never `>=`. A proposer quoting a seq this
    // authority has not reached is describing a chain this one is not on.
    const out = propose(at(4, 90).checkpointer);
    expect(bodyOf(out, "checkpoint/reject")["code"]).toBe("CONFLICT");
  });

  it("hands the retry exactly the shape it must feed back", () => {
    // §9's declared identity: `checkpoint/reject.actual` IS
    // `checkpoint/propose.based_on`, "so a field added to one and not the
    // other leaves the rejection unable to supply what the retry needs".
    const h = at(4, 140);
    const actual = bodyOf(propose(h.checkpointer), "checkpoint/reject")["actual"] as Record<string, unknown>;
    const retry = h.checkpointer.propose(WRITER, { rid: "r2", based_on: actual, state_ref: "sha256:def" });
    expect(types(retry)).toEqual(["checkpoint/accept"]);
  });

  it("records nothing in the committed window for a rejection", () => {
    const h = at(4, 140);
    propose(h.checkpointer);
    expect(h.checkpointer.committed()).toEqual([]);
  });
});

describe("what a malformed proposal gets (#124)", () => {
  it("answers error/notice INVALID_MESSAGE, never checkpoint/reject", () => {
    // `checkpoint/reject`'s codes are CONFLICT, READ_ONLY and NOT_AUTHORITY
    // (§9's error table). INVALID_MESSAGE is raised by `op/reject` and
    // `error/notice` and by nothing else, so a shape violation here cannot
    // wear a checkpoint rejection.
    const h = at(4, 101);
    for (const body of [
      {},
      { rid: "r1" },
      { rid: "r1", based_on: { epoch: 4 }, state_ref: "x" },
      { rid: "r1", based_on: { epoch: 4, seq: "101" }, state_ref: "x" },
      { rid: "r1", based_on: { epoch: 4, seq: 101 } },
      { rid: "r1", based_on: null, state_ref: "x" },
      { based_on: { epoch: 4, seq: 101 }, state_ref: "x" },
    ]) {
      const out = h.checkpointer.propose(WRITER, body as Record<string, unknown>);
      expect(types(out), JSON.stringify(body)).toEqual(["error/notice"]);
      expect(bodyOf(out, "error/notice")["code"]).toBe("INVALID_MESSAGE");
    }
  });

  it("does not touch the committed window on a malformed proposal", () => {
    const h = at(4, 101);
    h.checkpointer.propose(WRITER, {});
    expect(h.checkpointer.committed()).toEqual([]);
  });
});

describe("a converted session accepts no checkpoint (#124)", () => {
  it("answers READ_ONLY before comparing anything", () => {
    // §9: READ_ONLY rides three rejects, not one, and the row says why —
    // "§10.4 loops a proposer on reject, so a converted session that answered
    // only `op/submit` would leave … a checkpointer looping on a proposal no
    // runtime can persist".
    const position = { epoch: 4, seq: 101 };
    const c = createCheckpointer({ position: () => position, readOnly: true });
    const out = propose(c);
    expect(types(out)).toEqual(["checkpoint/reject"]);
    const reject = bodyOf(out, "checkpoint/reject");
    expect(reject["code"]).toBe("READ_ONLY");
    // Not a CONFLICT: nothing was compared, so reporting an `actual` would
    // invite the retry the code exists to stop. "A client MUST stop the
    // ACTIVITY the carrying reject answers … none of the three is a backoff."
    expect("actual" in reject).toBe(false);
    expect(c.committed()).toEqual([]);
  });
});

describe("the committed window (#124)", () => {
  it("holds accepted checkpoints newest first", () => {
    const h = at(4, 101);
    propose(h.checkpointer, { state_ref: "one" });
    h.move(4, 102);
    propose(h.checkpointer, { based_on: { epoch: 4, seq: 102 }, state_ref: "two" });
    expect(h.checkpointer.committed().map((c) => c.state_ref)).toEqual(["two", "one"]);
  });

  it("holds entries that ARE checkpoint/accept bodies, field for field", () => {
    // §9's declared identity with `snapshot/data.committed`: "the window is a
    // set of past accepts, tested by pure membership", so a second declaration
    // of the shape "could drift and silently change what membership compares".
    const h = at(4, 101);
    const accept = bodyOf(propose(h.checkpointer), "checkpoint/accept");
    expect(h.checkpointer.committed()[0]).toEqual(accept);
  });

  it("is bounded, and drops the OLDEST when it overflows", () => {
    // §9: "a bounded recent window, not a history — proposed 16 entries,
    // frozen floor 8". A client whose tracked accept ages out of it reads
    // unconfirmed, which is the conservative direction.
    const h = at(4, 0);
    for (let i = 1; i <= COMMITTED_WINDOW + 5; i++) {
      h.move(4, i);
      propose(h.checkpointer, { based_on: { epoch: 4, seq: i }, state_ref: `s${i}` });
    }
    const window = h.checkpointer.committed();
    expect(window).toHaveLength(COMMITTED_WINDOW);
    expect(window[0]!.state_ref).toBe(`s${COMMITTED_WINDOW + 5}`);
    expect(window[window.length - 1]!.state_ref).toBe(`s${6}`);
  });

  it("is at least the frozen floor, and the proposed value by default", () => {
    // "proposed-tunable above frozen floors (half the proposed values)".
    expect(COMMITTED_WINDOW).toBe(16);
    expect(COMMITTED_WINDOW).toBeGreaterThanOrEqual(8);
  });

  it("hands out a window nobody can edit from outside", () => {
    // A client tests pure membership against this. A caller that could push
    // an entry in could make a checkpoint that never committed read as
    // confirmed.
    const h = at(4, 101);
    propose(h.checkpointer);
    expect(Object.isFrozen(h.checkpointer.committed())).toBe(true);
    expect(Object.isFrozen(h.checkpointer.committed()[0])).toBe(true);
  });

  it("is REPLACED by an adoption, never merged into", () => {
    // §9: "Adopting an authority REPLACES the window; it never merges into
    // it … merging would keep members the surviving chain never had … a
    // dead-fork entry would survive into the window this client later serves
    // as a claimant, and a client testing pure membership against it would
    // CONFIRM side effects for a checkpoint that never committed."
    const h = at(4, 101);
    propose(h.checkpointer, { state_ref: "from-the-dead-fork" });
    h.checkpointer.adopt([{ epoch: 5, world_seq: 200, state_ref: "from-the-survivor" }]);
    expect(h.checkpointer.committed().map((c) => c.state_ref)).toEqual(["from-the-survivor"]);
  });

  it("adopts an empty window rather than keeping what it had", () => {
    // Shortness reads as unconfirmed, which is correct. Keeping the old
    // entries would be the over-inclusive direction, which is the unsafe one.
    const h = at(4, 101);
    propose(h.checkpointer);
    h.checkpointer.adopt([]);
    expect(h.checkpointer.committed()).toEqual([]);
  });

  it("truncates an over-long adopted window to the bound", () => {
    const h = at(4, 101);
    const many = Array.from({ length: COMMITTED_WINDOW + 4 }, (_, i) => ({
      epoch: 5,
      world_seq: 200 + i,
      state_ref: `a${i}`,
    }));
    h.checkpointer.adopt(many);
    expect(h.checkpointer.committed()).toHaveLength(COMMITTED_WINDOW);
    expect(h.checkpointer.committed()[0]!.state_ref).toBe("a0");
  });
});
