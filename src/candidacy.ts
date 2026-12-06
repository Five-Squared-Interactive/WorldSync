// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Candidacy timing — what starts a claim, and when it goes out.
 *
 * **What starts one.** §3.3: "**Loss detection is the transport binding's
 * liveness verdict — never ops-channel silence.** A quiet session is healthy
 * (an active-movement session's ops channel is silent — pose rides the state
 * channel), so protocol-level silence MUST NOT trigger candidacy: that rule
 * would depose a healthy idle authority every interval, forever."
 *
 * Which is why silence is not an input to this module. There is no quiet
 * timer to arm and no heartbeat in the grammar to miss; the engine consumes a
 * verdict it did not compute, and the binding that computed it is an annex
 * (C2). The absence is the design, not an omission.
 *
 * **What paces one, and where the design contradicts itself.** §3.3 forbids
 * the member id by name: "**The candidacy timer is the other job, and it must
 * not use the id.** Member ids grow monotonically across a session's life, so
 * `id × 500 ms` would eventually stagger a peer by minutes. The timer uses
 * the claimant's local ORDINAL among the live members it last saw — `T(r) =
 * r × 500 ms` where r is that position, 0 for the peer that believes itself
 * next in line."
 *
 * §10.5's sequence diagram then writes `authority/claim { … } after
 * T(rank)` — and rank IS the member id (§3.3), so the diagram asks for
 * precisely what the prose forbids. **The prose governs** here, because an implementer following the diagram builds a peer that eventually
 * never claims at all.
 *
 * The ordinal is set-dependent where the rank must not be, and §3.3 says why
 * that is safe here: "This quantity IS set-dependent and that is safe here: a
 * stale or inflated ordering costs extra concurrent claims, never a tie and
 * never a fork." Extra claims are resolved by the algebra in one observation;
 * a tie is not resolved at all.
 *
 * Sans-I/O: the clock arrives as a number, the timer is asked for by name at
 * an absolute time, and everything leaves as an effect.
 */

import { PROTOCOL_VERSION, type Envelope, type MessageType } from "./codec.js";
import { publish, setTimer, type Effect } from "./effects.js";
import { claimEpoch } from "./elector.js";

/**
 * §3.3's step: `T(r) = r × 500 ms`.
 *
 * Untagged in the document, unlike every other number in §7, which are all
 * "proposed-tunable above frozen floors". Treated as proposed.
 */
export const STAGGER_STEP_MS = 500;

/** The one timer this module asks for. Named, never a closure. */
export const CANDIDACY_TIMER = "candidacy";

export interface LiveMember {
  readonly member: number;
  /**
   * An entry this node INHERITED and its peers were never told about (§6).
   * It exists only to answer a member claim, and it is "not broadcast as
   * present, not addressable, and **not counted in the candidacy ordinal**".
   */
  readonly provisional?: boolean;
}

export interface LossInput {
  readonly own: { readonly member: number; readonly tiebreak: string };
  /** The member this node believes holds authority. */
  readonly authority: number;
  readonly highestSeenEpoch: number;
  /** Where this node's replica stands — the claim's `last_seq` (§6). */
  readonly lastSeq: number;
  readonly live: readonly LiveMember[];
  /** The roster's current generation for a member, or undefined if it holds none. */
  readonly currentGen: (member: number) => number | undefined;
  readonly nowMs: number;
  /** The transport binding's verdict. The engine never computes one. */
  readonly verdict: { readonly member: number; readonly gen: number };
  /** True when this node already has a claim outstanding. */
  readonly pending?: boolean;
}

const frame = (type: MessageType, body: Record<string, unknown>): Envelope => ({
  v: PROTOCOL_VERSION,
  type,
  body,
});

/**
 * This node's position among the live members it last saw, counting from zero
 * and skipping anything a peer could not also count.
 *
 * `excluded` is the member the verdict is about. It does not count, because
 * if the departing authority still did then every ordinal would shift by one
 * and nobody would draw `T(0)` — the session would pay a stagger step it need
 * never pay. This reading is ours: the document says only "the live members
 * it last saw".
 */
export function candidacyOrdinal(own: number, live: readonly LiveMember[], excluded: number): number {
  let below = 0;
  for (const entry of live) {
    if (entry.provisional === true) continue;
    if (entry.member === excluded) continue;
    if (entry.member < own) below += 1;
  }
  return below;
}

/**
 * A liveness verdict arrives. Either it starts a candidacy or it does not,
 * and four separate conditions say it does not.
 */
export function onAuthorityLost(input: LossInput): Effect[] {
  const { verdict } = input;

  // §9, as a MUST: "An authority MUST discard a liveness verdict whose `gen`
  // is not the member's current one." The race it is written against is real
  // — "a silent socket death with a 15 s ICE-consent timer, resumed in 2 s" —
  // and acting on the stale verdict would depose an authority that is live.
  // A member the roster no longer holds fails the same check, since it has no
  // current generation to match.
  if (input.currentGen(verdict.member) !== verdict.gen) return [];

  // A verdict about anyone else is a departure for the roster to handle, not
  // a succession. Candidacy is about the authority and nothing else.
  if (verdict.member !== input.authority) return [];

  // A node cannot succeed itself.
  if (input.own.member === input.authority) return [];

  // One claim at a time. A second verdict inside the window must not re-arm
  // the timer, or a flapping transport would push the claim further and
  // further out — the peer most eager to see the loss would be the last to
  // act on it.
  if (input.pending === true) return [];

  const ordinal = candidacyOrdinal(input.own.member, input.live, verdict.member);
  // Absolute, not a delay. The engine decides WHEN, and a host that fires
  // late owes a late call rather than a rescheduled one.
  return [setTimer(CANDIDACY_TIMER, input.nowMs + ordinal * STAGGER_STEP_MS)];
}

/**
 * The timer fired. Send the claim.
 *
 * §3.3 sends it "on EVERY channel it still holds — the surviving mesh data
 * channels, point-to-point to each reachable roster member — best-effort,
 * with the demotion obligation below providing the transitive closure."
 * Which channels that actually reaches is the host adapter's business; the
 * engine owes one broadcast, and the algebra tolerates a peer that hears
 * nothing because that peer gets its own verdict and claims in turn.
 */
export function onCandidacyTimer(input: LossInput): Effect[] {
  return [
    publish(
      frame("authority/claim", {
        epoch: claimEpoch(input.highestSeenEpoch),
        rank: input.own.member,
        tiebreak: input.own.tiebreak,
        last_seq: input.lastSeq,
      }),
    ),
  ];
}
