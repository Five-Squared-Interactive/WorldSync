// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Candidacy timing: what starts a claim, and when it goes out.
 *
 * **What starts one, and what must not.** §3.3: "**Loss detection is the
 * transport binding's liveness verdict — never ops-channel silence.** A quiet
 * session is healthy (an active-movement session's ops channel is silent —
 * pose rides the state channel), so protocol-level silence MUST NOT trigger
 * candidacy: that rule would depose a healthy idle authority every interval,
 * forever." The engine consumes a verdict it did not compute, and there is no
 * heartbeat message in the grammar at all.
 *
 * **The timer's quantity is the ORDINAL, not the rank — and the design's own
 * diagram gets this wrong.** §3.3: "**The candidacy timer is the other job,
 * and it must not use the id.** Member ids grow monotonically across a
 * session's life, so `id × 500 ms` would eventually stagger a peer by
 * minutes. The timer uses the claimant's local ORDINAL among the live members
 * it last saw — `T(r) = r × 500 ms` where r is that position, 0 for the peer
 * that believes itself next in line." §10.5's sequence diagram nonetheless
 * writes `authority/claim { … } after T(rank)`, and rank IS the member id, so
 * the diagram asks for exactly the thing the prose forbids. The prose governs.
 *
 * Why the set-dependence is safe here when it is fatal for rank: "This
 * quantity IS set-dependent and that is safe here: a stale or inflated
 * ordering costs extra concurrent claims, never a tie and never a fork."
 *
 * **Provisional entries do not count.** §3.3: "Provisional entries do not
 * count toward the ordinal (they are not live), so a claimant's stagger
 * matches what its peers compute." §6 puts it from the other side: such an
 * entry is "not broadcast as present, not addressable, and **not counted in
 * the candidacy ordinal**", because "an entry they were never told about
 * would desynchronize a quantity that only works when everyone derives it
 * from the same set".
 *
 * **Verdicts are generation-scoped.** §9, as a MUST: "**An authority MUST
 * discard a liveness verdict whose `gen` is not the member's current one**",
 * written against a real race — "a silent socket death with a 15 s
 * ICE-consent timer, resumed in 2 s".
 */
import { describe, expect, it } from "vitest";
import type { Envelope } from "../src/codec.js";
import type { Effect, PublishEffect, SetTimerEffect } from "../src/effects.js";
import {
  CANDIDACY_TIMER,
  STAGGER_STEP_MS,
  candidacyOrdinal,
  onAuthorityLost,
  onCandidacyTimer,
  type LossInput,
} from "../src/candidacy.js";

const live = (...members: readonly (number | [number, "provisional"])[]) =>
  members.map((m) => (Array.isArray(m) ? { member: m[0], provisional: true } : { member: m }));

const input = (over: Partial<LossInput> = {}): LossInput => ({
  own: { member: 37, tiebreak: "m37" },
  authority: 0,
  highestSeenEpoch: 7,
  lastSeq: 140,
  live: live(0, 12, 20, 30, 37, 44, 99),
  currentGen: () => 3,
  nowMs: 1_000_000,
  verdict: { member: 0, gen: 3 },
  ...over,
});

const timers = (effects: readonly Effect[]) => effects.filter((e): e is SetTimerEffect => e.kind === "setTimer");
const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.filter((e): e is PublishEffect => e.kind === "publish").map((e) => e.frame);

describe("the ordinal, which is not the rank (#277)", () => {
  it("counts live members below this one, and is zero for the next in line", () => {
    // "0 for the peer that believes itself next in line."
    expect(candidacyOrdinal(12, live(0, 12, 20, 37), 0)).toBe(0);
    expect(candidacyOrdinal(20, live(0, 12, 20, 37), 0)).toBe(1);
    expect(candidacyOrdinal(37, live(0, 12, 20, 37), 0)).toBe(2);
  });

  it("excludes the member the verdict is about", () => {
    // If the departing authority still counted, every
    // ordinal would be shifted by one and NOBODY would draw T(0) — the
    // session would pay a stagger step it need never have paid.
    expect(candidacyOrdinal(12, live(0, 12, 20), 0)).toBe(0);
    expect(candidacyOrdinal(12, live(0, 12, 20), 99)).toBe(1);
  });

  it("excludes PROVISIONAL entries, because peers cannot see them", () => {
    // The quantity "only works when everyone derives it from the same set",
    // and a provisional entry is one this claimant inherited and its peers
    // were never told about.
    expect(candidacyOrdinal(37, live(0, [12, "provisional"], 20, [30, "provisional"], 37), 0)).toBe(1);
  });

  it("is unaffected by members above this one", () => {
    expect(candidacyOrdinal(20, live(0, 12, 20, 44, 99, 400), 0)).toBe(1);
  });

  it("does not depend on the member ids being contiguous", () => {
    // The whole point of the ordinal: ids grow all session, positions do not.
    expect(candidacyOrdinal(9_001, live(0, 8_000, 9_001), 0)).toBe(1);
  });
});

describe("the stagger is the ordinal times a step (#277)", () => {
  it("multiplies the step, so the next in line waits nothing", () => {
    expect(STAGGER_STEP_MS).toBe(500);
    const out = onAuthorityLost(input({ own: { member: 12, tiebreak: "m12" } }));
    expect(timers(out)[0]!.atMs).toBe(1_000_000);
  });

  it("staggers by POSITION, not by member id — the bug the diagram asks for", () => {
    // Member 37 sits fourth among the live members once the authority is
    // excluded (12, 20, 30, then 37), so it waits three steps. Staggering on
    // the id would wait 37 steps, and a long-lived session would push a peer
    // out by minutes.
    const out = onAuthorityLost(input());
    expect(timers(out)[0]!.atMs).toBe(1_000_000 + 3 * STAGGER_STEP_MS);
    expect(timers(out)[0]!.atMs).not.toBe(1_000_000 + 37 * STAGGER_STEP_MS);
  });

  it("asks for the timer by name and at an absolute time", () => {
    // The engine owns no timers it did not inject, and a late host owes a
    // late call rather than a rescheduled one.
    const out = onAuthorityLost(input());
    expect(timers(out)).toHaveLength(1);
    expect(timers(out)[0]!.name).toBe(CANDIDACY_TIMER);
  });

  it("emits nothing but the timer — a claim goes out when the timer fires", () => {
    // "Staggering reduces concurrent claims; it cannot prevent them (peers
    // reach their loss verdicts at different instants)." Claiming immediately
    // would remove the stagger's only purpose.
    const out = onAuthorityLost(input());
    expect(out.map((e) => e.kind)).toEqual(["setTimer"]);
  });
});

describe("what does NOT start a candidacy (#277)", () => {
  it("a verdict about someone who is not the authority", () => {
    // That is a departure for the roster to handle, not a succession.
    expect(onAuthorityLost(input({ verdict: { member: 44, gen: 3 } }))).toEqual([]);
  });

  it("a verdict whose generation is not the member's current one", () => {
    // §9's MUST. The scenario: a socket dies silently, a 15 s consent timer
    // is still running, and the member resumed two seconds in. Acting on the
    // stale verdict would depose an authority that never left.
    expect(onAuthorityLost(input({ verdict: { member: 0, gen: 2 }, currentGen: () => 3 }))).toEqual([]);
  });

  it("a verdict about a member the roster no longer holds", () => {
    expect(onAuthorityLost(input({ currentGen: () => undefined }))).toEqual([]);
  });

  it("this node being the authority itself", () => {
    // A node cannot succeed itself, and a verdict naming it is either stale
    // or a binding fault.
    expect(onAuthorityLost(input({ own: { member: 0, tiebreak: "m0" }, authority: 0 }))).toEqual([]);
  });

  it("this node already having a claim outstanding", () => {
    // A second verdict during the window must not double the timer, or a
    // flapping transport would push the claim further and further out.
    expect(onAuthorityLost(input({ pending: true }))).toEqual([]);
  });
});

describe("the claim the timer sends (#277)", () => {
  it("carries §9's four fields and nothing else", () => {
    const out = onCandidacyTimer(input());
    expect(frames(out)).toHaveLength(1);
    const body = frames(out)[0]!.body;
    expect(Object.keys(body).sort()).toEqual(["epoch", "last_seq", "rank", "tiebreak"]);
  });

  it("quotes the member id as the rank, and the epoch one above the highest seen", () => {
    const body = frames(onCandidacyTimer(input()))[0]!.body;
    expect(body["rank"]).toBe(37);
    expect(body["tiebreak"]).toBe("m37");
    expect(body["epoch"]).toBe(8);
    expect(body["last_seq"]).toBe(140);
  });

  it("broadcasts it rather than sending it to one peer", () => {
    // §3.3: "on EVERY channel it still holds — the surviving mesh data
    // channels, point-to-point to each reachable roster member — best-effort,
    // with the demotion obligation below providing the transitive closure."
    // Which channels that reaches is the host's; the engine owes one publish.
    const out = onCandidacyTimer(input());
    expect(out.map((e) => e.kind)).toEqual(["publish"]);
  });

  it("is the same claim whether it goes out on time or late", () => {
    // Absolute deadlines mean a late host owes a late call, and the claim's
    // terms do not depend on when it is sent.
    const early = frames(onCandidacyTimer(input({ nowMs: 1_000_000 })))[0]!.body;
    const late = frames(onCandidacyTimer(input({ nowMs: 9_000_000 })))[0]!.body;
    expect(late).toEqual(early);
  });
});
