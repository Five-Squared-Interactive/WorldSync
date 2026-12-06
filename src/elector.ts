// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The elector —§2's "epochs, candidacy timing, fencing", and the
 * ninth and last module of the engine.
 *
 * This file is the claim algebra: who wins a contested authority, and what
 * each node does about the answer. Candidacy timing and the effects of
 * assuming authority follow in later slices.
 *
 * §3.3's three rules, verbatim, because everything below is one of them:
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
 * What they buy: "The lowest surviving rank therefore wins by RULE, not by
 * timing, and two same-epoch claimants converge in one observation."
 *
 * **Selection is a total function of a claim's own contents, and the
 * signature is what guarantees it.** §9 rejected a draft in which a roster
 * check could "prefer" a matching claim: "that is a selection rule keyed on
 * LOCAL state: a receiver holding the roster entry prefers the matching claim
 * while a receiver on the far side of the fork, holding no entry, applies
 * lowest-wins and takes the other one — different winners at different peers,
 * with equal epochs and equal ranks so neither cancels nor demotes." A
 * verifying receiver "may log, surface, or refuse to TRUST a claim's
 * provenance — it may not change which claim wins." `compareClaims` takes two
 * claims. There is no roster to pass it, so there is none to be keyed on.
 *
 * **Three judgement calls where the document is ambiguous.**
 *
 * *Equal ranks are possible.* §3.3 says two claimants "CANNOT quote the same
 * rank". §9 says they can — "two claimants on a same-epoch fork, having
 * observed different sets, can mint the same id for different peers" — and
 * introduces `tiebreak` for exactly that, argues its shape through three
 * rejected forms, and adds the exact-tie retry. §9 is the corrective round,
 * and §3.3's sentence undercuts itself in its own clause ("cannot quote the
 * same rank" *and* "the tiebreak always has something to break on"). This
 * follows §9.
 *
 * *The tiebreak is the third term of the same comparison in all three rules.*
 * §9 patches selection explicitly and never restates (i) or (iii) with a
 * tiebreak term, so on equal epoch and equal rank those two are formally
 * silent. One lexicographic comparison, used everywhere, is the only reading
 * that does not leave a live fork unresolved.
 *
 * *One merged predicate, because (i) and (iii) leave a row uncovered.* A
 * pending candidate observing a strictly higher epoch from a HIGHER rank fits
 * neither: (i) requires a lower rank, and (iii) reaches it only if a pending
 * claimant counts as a "claiming authority". Answering "hold" there would
 * leave a node claiming at a stale epoch while rule (ii) told it to adopt the
 * winner — two contradictory states in one node. So: **stand down unless my
 * own triple strictly beats the observed one.** That collapses (i) and (iii)
 * into one rule and changes no covered case.
 *
 * Sans-I/O: pure functions over plain records. No clock, no randomness, no
 * roster, no effects.
 */

/**
 * An `authority/claim` body (§9): `{ epoch, rank, tiebreak, last_seq }`.
 *
 * `rank` **is the member id** — §3.3: "Rank IS the member id, not a position
 * computed over a set … the value quoted in `authority/claim` is that id
 * itself." An ordinal would be set-dependent, and "Two peers counting
 * different sets can then compute the same ordinal, and equal quoted ranks
 * defeat the tiebreak entirely."
 *
 * `tiebreak` is authority-minted at attach and governed by §9's `wid`
 * uniqueness rule by reference: unique without coordination, and never
 * derived from anything two forks compute alike.
 *
 * `last_seq` is where the winner continues the chain (§6). It is **not** a
 * term in who wins, and §3.3 records it as a rejected fencing key: in a
 * same-epoch dual fork "an accept at 101 is *below* L's `last_seq` of 110 yet
 * sits on the dead fork, so the key silently keeps it".
 */
export interface Claim {
  readonly epoch: number;
  readonly rank: number;
  readonly tiebreak: string;
  readonly last_seq: number;
}

/** What this node currently is, and the two epoch registers it holds. */
export interface ElectorView {
  /**
   * The highest epoch this node has SEEN — the fence on CLAIMS. §3.3: "a
   * receiver ignores traffic from any epoch lower than the highest it has
   * seen."
   *
   * Deliberately distinct from `attachedEpoch` below, which is what §6's gap
   * rule compares ordered traffic against. In the ordinary case they
   * coincide; they do not when a claim at a higher epoch has been seen but
   * not yet adopted, and one variable for both would silently conflate them.
   */
  readonly highestSeenEpoch: number;
  readonly own: { readonly member: number; readonly tiebreak: string };
  readonly role: "acting" | "claiming" | "client";
  /** The claim this node has outstanding, when its role is `claiming`. */
  readonly pending?: Claim;
}

export type Reaction =
  /** Below the fence: stale traffic, and nothing to do about it. */
  | { readonly kind: "ignore" }
  /** My own standing still wins. A candidate re-claims at THIS epoch, never a higher one. */
  | { readonly kind: "hold"; readonly epoch: number }
  /** An exact tie on all three terms: cancel and re-claim with a freshly drawn tiebreak. */
  | { readonly kind: "retie"; readonly epoch: number }
  /** I was acting or claiming and I lose. Carries obligations (§3.3). */
  | { readonly kind: "demote"; readonly winner: Claim }
  /** I was a client. Re-attach to the winner (rule ii). */
  | { readonly kind: "adopt"; readonly winner: Claim };

/**
 * One lexicographic comparison: **epoch descending, rank ascending, tiebreak
 * ascending.** Negative when `a` is the stronger claim.
 *
 * "Lowest wins" applies to rank and tiebreak. It never applies to the epoch,
 * which a higher value wins.
 */
export function compareClaims(a: Claim, b: Claim): number {
  if (a.epoch !== b.epoch) return b.epoch - a.epoch;
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.tiebreak === b.tiebreak) return 0;
  return a.tiebreak < b.tiebreak ? -1 : 1;
}

/**
 * The epoch a candidate mints: one above the highest it has seen.
 *
 * The derivation is never stated normatively. §3.3 writes `epoch: e+1`
 * without defining `e`; the fence is stated over "the highest it has seen";
 * and the only place the two are joined is a §9 parenthetical explaining why
 * a naive retry livelocks — "same epoch re-derived from the same highest
 * observed value". This reads `e` as that highest observed epoch.
 */
export function claimEpoch(highestSeenEpoch: number): number {
  return highestSeenEpoch + 1;
}

/**
 * What this node does about an observed claim.
 *
 * The standing a node compares with is its own claim when it has one, and
 * otherwise a claim it could make at the epoch it holds — which is what makes
 * one predicate serve an acting authority and a pending candidate alike.
 */
export function reactToClaim(view: ElectorView, observed: Claim): Reaction {
  // The fence, first and unconditionally. Below the highest epoch seen there
  // is nothing to adopt and nothing to lose to — including for a returning
  // partition-mate, which is the case §3.3 writes it for.
  if (observed.epoch < view.highestSeenEpoch) return { kind: "ignore" };

  if (view.role === "client") return { kind: "adopt", winner: observed };

  // An acting authority's standing is a claim it has not had to send: its own
  // member id at the epoch it holds. Giving it the same shape as a pending
  // claim is what lets (i) and (iii) be one rule.
  const mine: Claim =
    view.pending ??
    { epoch: view.highestSeenEpoch, rank: view.own.member, tiebreak: view.own.tiebreak, last_seq: 0 };

  const order = compareClaims(mine, observed);
  // An exact tie on epoch, rank AND tiebreak. §9: "both claimants cancel and
  // re-claim with a FRESHLY DRAWN tiebreak, each self-minted for that
  // re-claim." The epoch does not move — the rejected form "spaces the
  // MESSAGES and changes no TERM … so round two ties identically and the
  // session livelocks". Drawing the new tiebreak is the caller's, through the
  // same injected seam every other unpredictable value arrives by.
  if (order === 0) return { kind: "retie", epoch: mine.epoch };
  // Strictly stronger: hold, and re-claim at THIS epoch. "it wins by rank,
  // not by minting a higher epoch" — escalating here would beat a peer this
  // node should lose to, and that peer would escalate in turn.
  if (order < 0) return { kind: "hold", epoch: mine.epoch };
  // Otherwise the observed claim wins, and standing down carries obligations.
  return { kind: "demote", winner: observed };
}


/**
 * Where a client stands in the ordered stream: the epoch it ATTACHED under,
 * and the last seq it applied.
 *
 * Two registers rather than one, and separate from `highestSeenEpoch` above.
 * A client can have SEEN a claim at a higher epoch without having adopted it,
 * and §9 is explicit that seeing is not adopting — "adoption runs through the
 * election rules and a re-attach".
 */
export interface StreamPosition {
  readonly attachedEpoch: number;
  readonly localSeq: number;
}

export type FrameReaction =
  /** Stale replay, or out-of-order delivery from a misbehaving host. */
  | { readonly kind: "ignore" }
  /** The very next seq at the attached epoch. Apply it. */
  | { readonly kind: "apply" }
  /**
   * Re-fetch the snapshot and resume from its `world_seq`.
   *
   * There is deliberately no `adopt` member. §9: "a frame at a HIGHER epoch
   * triggers the §6 re-fetch without constituting adoption — adoption runs
   * through the election rules and a re-attach, and treating the frame as
   * adoption would make it a second, weaker path into the state the whole
   * chapter fences." A type with no such member cannot be talked into one.
   */
  | { readonly kind: "refetch" };

/**
 * §6's gap rule, over ordered traffic: "a client that receives `op/apply`
 * with `seq > local_seq + 1`, or a higher `epoch` than it attached under,
 * MUST re-fetch the snapshot and resume from its `world_seq` — and MUST
 * discard any frame at or below its local `(epoch, seq)` position (stale
 * replay, or out-of-order delivery from a misbehaving host)."
 *
 * A higher epoch re-fetches even with no gap in seq, because §9 requires the
 * bump alone to re-arm what a client tracks: "an observed epoch bump RE-ARMS
 * the tracked set whether or not any adoption accompanied it" — written
 * against an instance-mode restart, which bumps the epoch with no election
 * and no re-attach at all.
 */
export function reactToOrderedFrame(
  at: StreamPosition,
  frame: { readonly epoch: number; readonly seq: number },
): FrameReaction {
  if (frame.epoch > at.attachedEpoch) return { kind: "refetch" };
  // A lower epoch is stale however far ahead its seq — the returning
  // partition-mate, whose fork ran on while this client followed another.
  if (frame.epoch < at.attachedEpoch) return { kind: "ignore" };
  if (frame.seq <= at.localSeq) return { kind: "ignore" };
  if (frame.seq === at.localSeq + 1) return { kind: "apply" };
  return { kind: "refetch" };
}

/**
 * The re-claim after an exact tie: the same epoch, the same rank, a NEW
 * tiebreak.
 *
 * §9 names the wrong fix and why it fails: "'both cancel and re-claim after
 * randomized delays' spaces the MESSAGES and changes no TERM — same epoch
 * re-derived from the same highest observed value, same rank, same tiebreak —
 * so round two ties identically and the session livelocks."
 *
 * The value comes from the caller, because drawing one is impure and `src/`
 * may not reach for randomness. It is checked rather than trusted: a caller
 * that handed back the value it already had would reproduce the livelock
 * silently, and failing loudly at the seam is the cheaper failure.
 */
export function redrawClaim(tied: Claim, freshTiebreak: string): Claim {
  if (freshTiebreak === tied.tiebreak) {
    throw new Error("redraw must change the tiebreak, or the tie repeats identically and the session livelocks");
  }
  return { ...tied, tiebreak: freshTiebreak };
}
