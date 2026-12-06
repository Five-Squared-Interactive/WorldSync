// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The co-resident runtime seam.
 *
 * §2 names two of the engine's dependencies as seams rather than modules: the
 * op-pipeline "consults `lease-table` and the **authorizer seam** before
 * ordering", and the checkpointer "delegates persistence to the co-resident
 * runtime or the host". §4 binds the first of those: "Where WorldOS is
 * co-resident (the normal case), op authorization is WorldOS's
 * `can(principal, op, path)` — one grant table, one decision point."
 *
 * This is that seam, and the shape of it is a claim worth stating: the sync
 * engine knows **who** is asking and **where** they are writing, and nothing
 * at all about **what** they are writing. §1's "one deliberate shrink" is why
 * — "v-next carries opaque ordered operations … the entity vocabulary lives
 * where the entities live". An `intent` passes through this engine
 * uninspected, from `op/submit` to `op/apply`, and the runtime on the other
 * side of this interface is the only party that ever reads one.
 *
 * Everything here is SYNCHRONOUS, for the reason `verifyPrincipal` is: the
 * engine is a pure `events in → effects out` function, and an awaited call
 * inside it would make an op's effects depend on when a promise settled,
 * which is exactly the byte-identical-trace property enumerated test 2 pins.
 * A runtime whose answers are genuinely async caches them on its own side of
 * the seam; the design already requires per-session serialization of the
 * pipeline in the one mode where that is hard (§3.2).
 */

import type { Floor, PathState } from "./preconditions.js";

export interface RuntimeSeam {
  /**
   * §4's grant table. The op verb is not passed because the engine does not
   * know one — an intent is opaque here — so this asks the narrower question
   * the engine can actually pose: may this principal write at this path.
   */
  can(principal: string, path: string): boolean;

  /**
   * What is at a path right now, for evaluating a precondition (§9).
   *
   * Three states, and the third is not the absence of the other two: a
   * `"tombstone"` is a deliberate delete whose seq a client may quote in
   * `if_tombstone`, while `"absent"` means nothing is there at all. Collapsing
   * them is the failure `actual_state` was added to the conflict body to
   * prevent.
   */
  readPath(path: string): PathState;

  /**
   * The seq below which this authority's STORE no longer retains — "monotone
   * WITHIN one authority's store, and authority-held" (§9).
   *
   * `"none"` is not a missing answer; it is the answer of a party that "can
   * answer about nothing, ever", and an authority publishing it MUST refuse
   * every absence assertion. Every authority holding no co-resident runtime
   * publishes it, always, because opaque intents mean it can never learn that
   * a delete happened and so can never hold a tombstone.
   */
  retentionFloor(): Floor;

  /**
   * Mint the write id for a write about to be committed, if this runtime is
   * the committer.
   *
   * §9: "**Who mints, exactly one component: whoever COMMITS the write.** The
   * co-resident runtime mints in every mode where it exists … and the sync
   * authority mints only in a pure-sync session, where there is no runtime."
   *
   * So it is optional here, and the pipeline falls back to the host's nonce
   * when it is absent — which is the pure-sync case, where the sync authority
   * IS the committer. Either way the value must be "unique without
   * coordination", must not be client-chosen, and MUST NOT be derived from
   * `(epoch, seq)`, "which is exactly the quantity that collides across
   * same-epoch forks".
   */
  mintWid?(): string;
}
