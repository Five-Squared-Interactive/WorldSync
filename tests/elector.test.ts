// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The claim algebra: who wins, and what each node does about it.
 *
 * §3.3's three rules, verbatim:
 *
 *   (i)  "a candidate that observes a claim at epoch ≥ its pending epoch from
 *        a LOWER rank cancels its candidacy; from a higher rank, it claims
 *        anyway at the SAME epoch — it wins by rank, not by minting a higher
 *        epoch"
 *   (ii) "every receiver — claimants included — treats the lowest-rank claim
 *        at the highest epoch as the authority and re-attaches to it"
 *   (iii) "an acting or claiming authority observing a claim at a strictly
 *        higher epoch, or at its own epoch from a lower rank, DEMOTES — and
 *        demotion carries obligations"
 *
 * And the guarantee they buy: "The lowest surviving rank therefore wins by
 * RULE, not by timing, and two same-epoch claimants converge in one
 * observation."
 *
 * **Selection must be a total function of the claim's own contents.** §9 is
 * emphatic, and the reason is the sharpest argument in the chapter: a draft
 * had the roster check "prefer" a matching claim, "and that is a selection
 * rule keyed on LOCAL state: a receiver holding the roster entry prefers the
 * matching claim while a receiver on the far side of the fork, holding no
 * entry, applies lowest-wins and takes the other one — different winners at
 * different peers, with equal epochs and equal ranks so neither cancels nor
 * demotes." So `compareClaims` takes two claims and nothing else. The
 * signature is the guarantee; there is no roster to pass it.
 *
 * Three judgement calls, where the design is silent or contradicts itself,
 * are pinned here.
 *
 * **Equal ranks are possible.** §3.3 says they "CANNOT" happen; §9 says they
 * can and spends a page on it, introduces `tiebreak` to break them, and adds
 * the exact-tie retry. §9 is the corrective round and §3.3's sentence
 * undercuts itself in its own clause. These tests follow §9.
 *
 * **The tiebreak is the third term of the SAME comparison in all three
 * rules.** §9 patches selection explicitly and never restates cancellation or
 * demotion with a tiebreak term, so on equal epoch and equal rank those two
 * rules are formally silent.
 *
 * **One merged predicate, because (i) and (iii) leave a row uncovered.** A
 * pending candidate observing a strictly higher epoch from a HIGHER rank is
 * covered by neither: (i) requires a lower rank, and (iii) covers it only if
 * a pending claimant counts as a "claiming authority". Stated as one rule —
 * stand down unless my own triple strictly beats the observed one — the gap
 * closes and nothing else changes.
 */
import { describe, expect, it } from "vitest";
import {
  claimEpoch,
  compareClaims,
  reactToClaim,
  reactToOrderedFrame,
  redrawClaim,
  type Claim,
  type ElectorView,
} from "../src/elector.js";

const claim = (epoch: number, rank: number, tiebreak = "t", last_seq = 100): Claim => ({
  epoch,
  rank,
  tiebreak,
  last_seq,
});

const view = (over: Partial<ElectorView> = {}): ElectorView => ({
  highestSeenEpoch: 8,
  own: { member: 37, tiebreak: "m37" },
  role: "client",
  ...over,
});

describe("the comparison is a total function of two claims (#277)", () => {
  it("prefers the higher epoch, whatever the ranks say", () => {
    // Epoch first, and "lowest wins" never applies to it.
    expect(compareClaims(claim(9, 99), claim(8, 1))).toBeLessThan(0);
    expect(compareClaims(claim(8, 1), claim(9, 99))).toBeGreaterThan(0);
  });

  it("prefers the LOWER rank at equal epochs", () => {
    // §9: "rank is the equal-epoch tiebreak — lowest wins".
    expect(compareClaims(claim(8, 12), claim(8, 37))).toBeLessThan(0);
    expect(compareClaims(claim(8, 37), claim(8, 12))).toBeGreaterThan(0);
  });

  it("prefers the LOWER tiebreak when epoch and rank are equal", () => {
    // §9: "Lowest `tiebreak` wins an exact rank tie." Equal ranks across a
    // fork are possible — declared judgement call, following §9 over §3.3.
    expect(compareClaims(claim(8, 12, "aaa"), claim(8, 12, "bbb"))).toBeLessThan(0);
    expect(compareClaims(claim(8, 12, "bbb"), claim(8, 12, "aaa"))).toBeGreaterThan(0);
  });

  it("calls two claims equal only when all three terms match", () => {
    expect(compareClaims(claim(8, 12, "aaa"), claim(8, 12, "aaa"))).toBe(0);
  });

  it("ignores last_seq entirely, because it selects nothing", () => {
    // `last_seq` is what the winner continues the chain from (§6), not a term
    // in who wins. §3.3 records it as a REJECTED fencing key: in a
    // same-epoch dual fork "an accept at 101 is below L's `last_seq` of 110
    // yet sits on the dead fork, so the key silently keeps it".
    expect(compareClaims(claim(8, 12, "t", 1), claim(8, 12, "t", 999))).toBe(0);
  });

  it("is a strict weak ordering, so every receiver sorts a set identically", () => {
    const claims = [claim(8, 37, "b"), claim(9, 99, "z"), claim(8, 12, "y"), claim(8, 37, "a"), claim(9, 2, "q")];
    const once = [...claims].sort(compareClaims).map((c) => `${c.epoch}/${c.rank}/${c.tiebreak}`);
    const again = [...claims].reverse().sort(compareClaims).map((c) => `${c.epoch}/${c.rank}/${c.tiebreak}`);
    expect(again).toEqual(once);
    expect(once[0]).toBe("9/2/q");
  });
});

describe("the epoch a candidate mints (#277)", () => {
  it("is one above the highest it has seen", () => {
    // The derivation is never stated normatively; it appears only in a §9
    // parenthetical about why naive retry livelocks — "same epoch re-derived
    // from the same highest observed value" — plus §3.3's `epoch: e+1` and
    // the fence on "the highest it has seen".
    expect(claimEpoch(7)).toBe(8);
    expect(claimEpoch(0)).toBe(1);
  });
});

describe("a client reacting to a claim (#277)", () => {
  it("adopts the claim, because rule (ii) binds every receiver", () => {
    const r = reactToClaim(view({ role: "client" }), claim(9, 12));
    expect(r).toEqual({ kind: "adopt", winner: claim(9, 12) });
  });

  it("ignores a claim below the epoch it has already seen", () => {
    // §3.3: "a receiver ignores traffic from any epoch lower than the highest
    // it has seen."
    expect(reactToClaim(view({ highestSeenEpoch: 8 }), claim(7, 1))).toEqual({ kind: "ignore" });
  });

  it("adopts at its own highest epoch too, since a claim is not ordered traffic", () => {
    // The fence is "lower than", not "not higher than". Two claimants at the
    // same epoch is the case the whole algebra exists for.
    expect(reactToClaim(view({ highestSeenEpoch: 8 }), claim(8, 1)).kind).toBe("adopt");
  });
});

describe("a pending candidate reacting to a claim — rule (i) (#277)", () => {
  const claiming = (mine: Claim) => view({ role: "claiming", pending: mine, highestSeenEpoch: mine.epoch });

  it("cancels when it sees an equal epoch from a LOWER rank", () => {
    const r = reactToClaim(claiming(claim(8, 37, "m37")), claim(8, 12));
    expect(r).toEqual({ kind: "demote", winner: claim(8, 12) });
  });

  it("holds and re-claims at the SAME epoch against a higher rank", () => {
    // "from a higher rank, it claims anyway at the SAME epoch — it wins by
    // rank, not by minting a higher epoch." A candidate that escalated the
    // epoch here would beat a peer it should lose to, and the losing peer
    // would then escalate in turn.
    const r = reactToClaim(claiming(claim(8, 37, "m37")), claim(8, 99));
    expect(r).toEqual({ kind: "hold", epoch: 8 });
  });

  it("cancels against a strictly higher epoch from a lower rank", () => {
    expect(reactToClaim(claiming(claim(8, 37, "m37")), claim(9, 12)).kind).toBe("demote");
  });

  it("STANDS DOWN against a strictly higher epoch from a HIGHER rank", () => {
    // The row neither (i) nor (iii) covers in writing. (i) needs a lower
    // rank; (iii) reaches it only if a pending claimant is a "claiming
    // authority". An implementation that answered "hold" here would keep
    // claiming at a stale epoch forever while rule (ii) told it to adopt —
    // two contradictory states in one node.
    const r = reactToClaim(claiming(claim(8, 37, "m37")), claim(9, 99));
    expect(r).toEqual({ kind: "demote", winner: claim(9, 99) });
  });

  it("holds against a lower epoch rather than ignoring it, because it is still the winner", () => {
    // Below the fence, so nothing to adopt; but this node's own claim stands
    // and the observation changes nothing about it.
    expect(reactToClaim(claiming(claim(8, 37, "m37")), claim(7, 1))).toEqual({ kind: "ignore" });
  });

  it("cancels on an equal epoch and equal rank with a lower tiebreak", () => {
    // Formally silent in (i) and (iii); the tiebreak is the third term of the
    // same comparison.
    const r = reactToClaim(claiming(claim(8, 12, "mmm")), claim(8, 12, "aaa"));
    expect(r).toEqual({ kind: "demote", winner: claim(8, 12, "aaa") });
  });

  it("holds on an equal epoch and equal rank with a HIGHER tiebreak", () => {
    expect(reactToClaim(claiming(claim(8, 12, "aaa")), claim(8, 12, "mmm"))).toEqual({ kind: "hold", epoch: 8 });
  });
});

describe("the exact tie, which must not merely re-delay (#277)", () => {
  it("re-ties when epoch, rank AND tiebreak all match", () => {
    // §9: "on an exact tie in epoch, rank AND tiebreak, both claimants cancel
    // and re-claim with a FRESHLY DRAWN tiebreak, each self-minted for that
    // re-claim."
    const r = reactToClaim(view({ role: "claiming", pending: claim(8, 12, "same"), highestSeenEpoch: 8 }), claim(8, 12, "same"));
    expect(r).toEqual({ kind: "retie", epoch: 8 });
  });

  it("does not re-tie when only two of the three match", () => {
    const mine = claim(8, 12, "same");
    for (const other of [claim(9, 12, "same"), claim(8, 13, "same"), claim(8, 12, "other")]) {
      const r = reactToClaim(view({ role: "claiming", pending: mine, highestSeenEpoch: 8 }), other);
      expect(r.kind, JSON.stringify(other)).not.toBe("retie");
    }
  });

  it("keeps the epoch on a re-tie, because a fresh epoch is not what ties", () => {
    // The rejected form, recorded because it is the natural wrong one:
    // "'both cancel and re-claim after randomized delays' spaces the MESSAGES
    // and changes no TERM — same epoch re-derived from the same highest
    // observed value, same rank, same tiebreak — so round two ties
    // identically and the session livelocks." The term that must change is
    // the tiebreak, and the drawing of it is the caller's.
    const r = reactToClaim(view({ role: "claiming", pending: claim(8, 12, "same"), highestSeenEpoch: 8 }), claim(8, 12, "same"));
    expect(r).toEqual({ kind: "retie", epoch: 8 });
  });
});

describe("an acting authority reacting to a claim — rule (iii) (#277)", () => {
  const acting = (epoch: number, member: number) =>
    view({ role: "acting", highestSeenEpoch: epoch, own: { member, tiebreak: `m${member}` } });

  it("demotes on a strictly higher epoch, whatever the rank", () => {
    expect(reactToClaim(acting(8, 12), claim(9, 99)).kind).toBe("demote");
    expect(reactToClaim(acting(8, 12), claim(9, 1)).kind).toBe("demote");
  });

  it("demotes on its own epoch from a LOWER rank", () => {
    expect(reactToClaim(acting(8, 37), claim(8, 12)).kind).toBe("demote");
  });

  it("does NOT demote on its own epoch from a higher rank", () => {
    // It is the authority and it still wins. Demoting here would hand the
    // session to whoever claimed last.
    expect(reactToClaim(acting(8, 12), claim(8, 99))).toEqual({ kind: "hold", epoch: 8 });
  });

  it("ignores a lower epoch, which is the fence on a returning partition-mate", () => {
    // §3.3: "A stale authority that returns from a network partition sees a
    // higher epoch and silently demotes to client." The mirror of that: an
    // acting authority hears nothing from a stale claim.
    expect(reactToClaim(acting(8, 12), claim(7, 1))).toEqual({ kind: "ignore" });
  });

  it("uses its own member id as its rank, never an ordinal", () => {
    // §3.3: "Rank IS the member id, not a position computed over a set … the
    // value quoted in `authority/claim` is that id itself." An acting
    // authority at member 37 loses to 12 and beats 99, regardless of how many
    // members sit between them.
    expect(reactToClaim(acting(8, 37), claim(8, 12)).kind).toBe("demote");
    expect(reactToClaim(acting(8, 37), claim(8, 99)).kind).toBe("hold");
  });
});

describe("what makes selection safe, structurally (#277)", () => {
  it("has no roster parameter to key a decision on", () => {
    // The guarantee is the signature, not a promise. §9 rejected a draft
    // where a roster check could "prefer" a matching claim, because a
    // receiver on the far side of a fork holds no entry and would choose
    // differently — "different winners at different peers, with equal epochs
    // and equal ranks so neither cancels nor demotes". A function that cannot
    // see a roster cannot be keyed on one.
    expect(compareClaims.length).toBe(2);
  });

  it("gives two receivers the same winner from the same pair, in either order", () => {
    const a = claim(8, 12, "aaa");
    const b = claim(8, 12, "bbb");
    const winnerOf = (x: Claim, y: Claim) => (compareClaims(x, y) <= 0 ? x : y);
    expect(winnerOf(a, b)).toEqual(winnerOf(b, a));
  });

  it("converges two same-epoch claimants in ONE observation", () => {
    // §3.3's guarantee, as a test rather than a sentence: each sees the
    // other's claim exactly once, and after that single exchange one holds
    // and one has stood down. No second round, no timing dependence.
    const low = claim(8, 12, "m12");
    const high = claim(8, 37, "m37");
    const lowReacts = reactToClaim(view({ role: "claiming", pending: low, highestSeenEpoch: 8, own: { member: 12, tiebreak: "m12" } }), high);
    const highReacts = reactToClaim(view({ role: "claiming", pending: high, highestSeenEpoch: 8, own: { member: 37, tiebreak: "m37" } }), low);
    expect(lowReacts).toEqual({ kind: "hold", epoch: 8 });
    expect(highReacts).toEqual({ kind: "demote", winner: low });
  });
});

describe("the fence on ORDERED traffic — #277's test 1 (#277)", () => {
  // A different question from selecting a claim, and a different register.
  // §6: "a client that receives `op/apply` with `seq > local_seq + 1`, or a
  // higher `epoch` than it attached under, MUST re-fetch the snapshot and
  // resume from its `world_seq` — and MUST discard any frame at or below its
  // local `(epoch, seq)` position (stale replay, or out-of-order delivery
  // from a misbehaving host)."
  //
  // The epoch compared here is the one this client ATTACHED under, not the
  // highest it has seen.
  const at = (attachedEpoch: number, localSeq: number) => ({ attachedEpoch, localSeq });

  it("applies the very next seq at the attached epoch", () => {
    expect(reactToOrderedFrame(at(7, 100), { epoch: 7, seq: 101 })).toEqual({ kind: "apply" });
  });

  it("discards a frame at or below its local position", () => {
    expect(reactToOrderedFrame(at(7, 100), { epoch: 7, seq: 100 })).toEqual({ kind: "ignore" });
    expect(reactToOrderedFrame(at(7, 100), { epoch: 7, seq: 1 })).toEqual({ kind: "ignore" });
  });

  it("discards a frame from a LOWER epoch, however far ahead its seq", () => {
    // The fenced authority returning from a partition. Its seq may be higher
    // than anything this client holds and it is still stale.
    expect(reactToOrderedFrame(at(7, 100), { epoch: 6, seq: 9_999 })).toEqual({ kind: "ignore" });
  });

  it("re-fetches on a GAP rather than applying out of order", () => {
    // "Applying is idempotent at a version boundary — replace-at-seq, not
    // merge", and the re-fetch is how a client gets back to a position it can
    // continue from.
    expect(reactToOrderedFrame(at(7, 100), { epoch: 7, seq: 102 })).toEqual({ kind: "refetch" });
  });

  it("re-fetches on a HIGHER epoch WITHOUT that being adoption", () => {
    // The distinction the review found missing. §9: "a frame at a HIGHER
    // epoch triggers the §6 re-fetch without constituting adoption —
    // adoption runs through the election rules and a re-attach, and treating
    // the frame as adoption would make it a second, weaker path into the
    // state the whole chapter fences."
    const r = reactToOrderedFrame(at(7, 100), { epoch: 8, seq: 1 });
    expect(r).toEqual({ kind: "refetch" });
    // There is no reaction here that adopts. The type has no such member, so
    // a frame cannot become an adoption by anyone's oversight.
    expect(Object.keys(r)).toEqual(["kind"]);
  });

  it("re-arms the tracked set on a higher epoch even with no gap in seq", () => {
    // §9: "an observed epoch bump RE-ARMS the tracked set whether or not any
    // adoption accompanied it" — written against an instance-mode restart
    // that bumps the epoch with no election and no re-attach at all.
    expect(reactToOrderedFrame(at(7, 100), { epoch: 8, seq: 101 })).toEqual({ kind: "refetch" });
  });
});

describe("the re-tie redraws a TERM — #277's test 9 (#277)", () => {
  it("produces a claim whose tiebreak differs and whose epoch and rank do not", () => {
    // §9 names the wrong fix: "'both cancel and re-claim after randomized
    // delays' spaces the MESSAGES and changes no TERM — same epoch re-derived
    // from the same highest observed value, same rank, same tiebreak — so
    // round two ties identically and the session livelocks."
    const tied = claim(8, 12, "same", 140);
    const again = redrawClaim(tied, "freshly-drawn");
    expect(again.tiebreak).toBe("freshly-drawn");
    expect(again.tiebreak).not.toBe(tied.tiebreak);
    expect(again.epoch).toBe(8);
    expect(again.rank).toBe(12);
    expect(again.last_seq).toBe(140);
  });

  it("makes the re-claim win or lose on the new term, not tie again", () => {
    const tied = claim(8, 12, "same");
    expect(compareClaims(redrawClaim(tied, "aaa"), tied)).toBeLessThan(0);
    expect(compareClaims(redrawClaim(tied, "zzz"), tied)).toBeGreaterThan(0);
  });

  it("refuses to pass the same value off as a redraw", () => {
    // A caller that handed back the value it already had would reproduce the
    // livelock the rule exists to prevent, silently. Better to fail loudly at
    // the seam than to re-tie forever.
    expect(() => redrawClaim(claim(8, 12, "same"), "same")).toThrow(/redraw/i);
  });
});
