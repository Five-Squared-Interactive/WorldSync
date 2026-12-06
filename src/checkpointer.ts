// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The checkpointer —§2's "If-Match checkpoint accept/reject;
 * durable-state seam".
 *
 * Tier 1, §4.5: "Durable state advances by **checkpoints**: a client proposes
 * a checkpoint carrying the version identifier of the state it built on
 * (`If-Match` discipline); the authority accepts it and bumps the version, or
 * rejects it with a defined stale-version error and the current version, and
 * the proposer refetches and retries."
 *
 * **The predicate is equality on a PAIR**, from §10.4: "`based_on == the
 * current (epoch, world_seq)`". Never seq-only and never `>=`. §9 says why the
 * epoch is there: "bare seqs can collide across a fork (a claimant continues
 * from ITS `last_seq`), and a divergent-state checkpoint must be rejectable" —
 * so a proposal built on a dead fork's `(e, 101)` is refused even when the
 * live chain has also reached 101.
 *
 * **This module is pure arbitration.** §10.4's proposer is the writer that
 * already holds the state; the authority decides and announces. Nothing here
 * persists anything, which is why the "durable-state seam" §2 names adds no
 * interface: the persistence already happened on the proposer's side, and the
 * accept is the record that it counted.
 *
 * **Two declared shape identities constrain it** (§9), and both exist because
 * "two declarations of one shape is the drift, and the cheapest fix is for the
 * second one not to exist":
 *
 * - `checkpoint/reject.actual` **is** `checkpoint/propose.based_on` — "§10.4's
 *   retry loop feeds the first straight into the second, so a field added to
 *   one and not the other leaves the rejection unable to supply what the retry
 *   needs".
 * - `snapshot/data.committed` **is** `checkpoint/accept` — "the window is a set
 *   of past accepts, tested by pure membership".
 *
 * Sans-I/O: the current position arrives through a getter, and everything else
 * is arithmetic on frozen records.
 */

import { PROTOCOL_VERSION, isValidIdentifier, type Envelope, type MessageType } from "./codec.js";
import { publish, send, type Effect } from "./effects.js";

/**
 * §9: the committed window is "a bounded recent window, not a history —
 * proposed 16 entries, frozen floor 8", under §7's proposed-tunable-above-
 * frozen-floors discipline.
 *
 * A tracked checkpoint that ages out reads as unconfirmed, which is the
 * conservative direction — and §7 requires that outcome to be "surfaced as
 * permanently unconfirmed, never silently dropped".
 */
export const COMMITTED_WINDOW = 16;

/** A position in the chain. One shape for `based_on` and for `actual` (§9). */
export interface Position {
  readonly epoch: number;
  readonly seq: number;
}

/** A `checkpoint/accept` body, which is also one entry of `snapshot/data.committed`. */
export interface CheckpointAccept {
  readonly epoch: number;
  readonly world_seq: number;
  readonly state_ref: string;
}

export interface Checkpointer {
  propose(member: number, body: Record<string, unknown>): Effect[];
  /** The bounded window, newest first. Frozen: a client tests membership against it. */
  committed(): readonly CheckpointAccept[];
  /**
   * Adopting an authority REPLACES the window; it never merges into it (§9).
   *
   * Merging would let a dead fork's accept survive into the window this peer
   * later serves as a claimant, and a client testing pure membership against
   * it "would CONFIRM side effects for a checkpoint that never committed".
   * Replacement makes the served window "a strict function of what the
   * surviving chain published, so the only failure left is shortness — which
   * reads unconfirmed, which is correct".
   */
  adopt(window: readonly CheckpointAccept[]): void;
}

const frame = (type: MessageType, body: Record<string, unknown>): Envelope => ({
  v: PROTOCOL_VERSION,
  type,
  body,
});

const isSeq = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function asPosition(value: unknown): Position | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!isSeq(candidate["epoch"]) || !isSeq(candidate["seq"])) return null;
  return { epoch: candidate["epoch"], seq: candidate["seq"] };
}

export function createCheckpointer(options: {
  position: () => Position;
  /** A CONVERTED session (§5) accepts no checkpoint, because no runtime can persist one. */
  readOnly?: boolean;
}): Checkpointer {
  // Named `recent` rather than after the thing it is.
  //
  // The import ban screens `src/` for platform globals, and the browser's
  // top-level object is one of them — so a local with that name, dotted,
  // trips a guard that cannot tell a local from the DOM. The guard is right
  // to be blunt: a variable by that name inside a sans-I/O engine reads as
  // the browser's for exactly as long as it takes to be wrong about it. It
  // caught this on its first run against this file, comment included.
  let recent: CheckpointAccept[] = [];

  const snapshot = (): readonly CheckpointAccept[] => Object.freeze(recent.slice());

  return {
    propose(member, body) {
      const to = String(member);
      const proposal: Record<string, unknown> =
        body !== null && typeof body === "object" && !Array.isArray(body) ? body : {};
      const rid = proposal["rid"];

      // READ_ONLY answers before anything is compared. §9 is explicit that
      // this code rides three rejects and not one, because "§10.4 loops a
      // proposer on reject, so a converted session that answered only
      // `op/submit` would leave … a checkpointer looping on a proposal no
      // runtime can persist". No `actual` accompanies it: nothing was
      // compared, and supplying one would invite the retry this code exists
      // to stop — "none of the three is a backoff".
      if (options.readOnly === true) {
        const payload: Record<string, unknown> = { code: "READ_ONLY" };
        if (typeof rid === "string") payload["rid"] = rid;
        return [send(to, frame("checkpoint/reject", payload))];
      }

      const based = asPosition(proposal["based_on"]);
      const stateRef = proposal["state_ref"];
      if (typeof rid !== "string" || !isValidIdentifier(rid) || based === null || typeof stateRef !== "string") {
        // Not a `checkpoint/reject`: that message's codes are CONFLICT,
        // READ_ONLY and NOT_AUTHORITY (§9's error table). INVALID_MESSAGE is
        // raised by `op/reject` and `error/notice` and by nothing else, so a
        // shape violation here cannot wear a checkpoint rejection.
        return [send(to, frame("error/notice", { code: "INVALID_MESSAGE", detail: "malformed checkpoint/propose" }))];
      }

      const actual = options.position();
      if (based.epoch !== actual.epoch || based.seq !== actual.seq) {
        return [
          send(
            to,
            frame("checkpoint/reject", {
              rid,
              code: "CONFLICT",
              // The same shape `based_on` has, so the retry can feed it
              // straight back (§9's declared identity).
              actual: { epoch: actual.epoch, seq: actual.seq },
            }),
          ),
        ];
      }

      // The accept carries no `rid`: §9 gives it as authority → all, and a
      // broadcast correlator would mean nothing to the members who did not
      // propose. The proposer recognises its own by `state_ref`, which is
      // also the only thing that distinguishes two same-epoch forks' accepts.
      const accepted: CheckpointAccept = Object.freeze({
        epoch: actual.epoch,
        world_seq: actual.seq,
        state_ref: stateRef,
      });
      recent = [accepted, ...recent].slice(0, COMMITTED_WINDOW);
      return [publish(frame("checkpoint/accept", { ...accepted }))];
    },

    committed() {
      return snapshot();
    },

    adopt(adopted) {
      // Replace, never merge — and truncate, because a window longer than the
      // bound is not a longer guarantee, it is an unbounded set on the wire.
      recent = adopted.slice(0, COMMITTED_WINDOW).map((entry) => Object.freeze({ ...entry }));
    },
  };
}
