// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Preconditions on `op/submit` — and the four-field conflict.
 *
 * **This module spans TWO steps of §7's fixed order, and keeping them apart is
 * the point.** The shape rule reads no state; the
 * comparison reads the path. Running the comparison early hands a `CONFLICT`
 * body — which discloses whether the path is live, tombstoned or absent, its
 * seq, and the authority's retention floor — to a principal the grant table
 * would refuse. So:
 *
 * - `preconditionShape` is the **grammar** step: at most one form, each well
 *   typed. Pure, and what lets §7's "a malformed frame never touches state"
 *   actually be true.
 * - `evaluatePrecondition` is **stateful** and runs after the grant and the
 *   lease. It assumes the shape has already been checked.
 *
 * §9 gives three forms and allows exactly one: "**at most one precondition is
 * present, and a frame carrying two is `INVALID_MESSAGE`** at §7's grammar
 * step, before any state is touched. The code has to be stated because both
 * alternative readings are wrong: evaluating one and ignoring the other
 * silently drops an assertion the client believed it made, and evaluating
 * both conjunctively invents a predicate no rule defines."
 *
 * The three assert different things about one path:
 *
 * - **`if_match: <seq>`** — a LIVE row at that seq. "addresses a LIVE row and
 *   nothing else: a tombstoned path is absent to every intermediary".
 * - **`if_absent: <floor>`** — "NO LIVE ROW AND NO TOMBSTONE at the path AND
 *   that `retention_floor` is still the value the client read". The floor is
 *   part of the assertion "because reaping bumps no `seq` and so fences
 *   nothing on its own: a reap between the client's read and its submit would
 *   otherwise let absence pass and silently revert a foreign delete".
 * - **`if_tombstone: <seq>`** — a tombstone at that seq, which the client has
 *   decided to write over "as an informed choice".
 *
 * The refusal is where the subtlety lives, and §9 argues every field of it
 * into existence rather than listing them:
 *
 * - **`expected_seq` is `0` for an absence assertion** — "a written path's seq
 *   is ≥ 1, so `0` is this design's spelling of 'nothing here'".
 * - **`actual_state` is required, not decorative.** Without it the triple
 *   cannot encode the branch the tombstone clause exists for: "`{ 0, 50, 40 }`
 *   reads as a LIVE row at 50 when there is none, while `{ 0, 0, 40 }` matches
 *   no branch at all".
 * - **`retention_floor` makes a refused absence distinguishable**: "`actual_seq:
 *   0` with a floor above the one the tag quoted means the write was refused
 *   for staleness, not because the path is occupied … Without it a client
 *   re-reads, sees the same absence, retries, and loops forever."
 *
 * And each branch tells the client what to do: `"live"` is displacement,
 * re-read and decide; `"tombstone"` names a seq it may quote in
 * `if_tombstone`; `"absent"` under an absence assertion with a risen floor is
 * staleness, while `"absent"` under `if_match` is **unanswerable — stop and
 * surface, never retry**, because the seq quoted "is not there and cannot be
 * recovered", and the natural reading would route it into a retry that loops
 * forever against a path whose answer is gone.
 *
 * Sans-I/O: a pure function of the body, what is at the path, and the
 * authority's current store floor. It reads no clock and touches nothing.
 */

/** What is at a path right now, as the co-resident runtime reports it. */
export interface PathState {
  readonly state: "live" | "tombstone" | "absent";
  /** A written path's seq is ≥ 1. An absent path reports 0 (§9). */
  readonly seq: number;
}

/**
 * A retention floor: the seq below which a store no longer retains, or the
 * sentinel for "this party can answer about nothing, ever".
 *
 * `"none"` is "a value of the floor TYPE everywhere a floor is carried, not a
 * special case of one paragraph", and "anywhere a rule compares a floor,
 * `"none"` is the TOP of the order, above every seq".
 */
export type Floor = number | "none";

export interface Conflict {
  readonly expected_seq: number;
  readonly actual_seq: number;
  readonly retention_floor: Floor;
  readonly actual_state: PathState["state"];
}

export type PreconditionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "INVALID_MESSAGE" }
  | { readonly ok: false; readonly code: "CONFLICT"; readonly conflict: Conflict };

const FORMS = ["if_match", "if_absent", "if_tombstone"] as const;

export type PreconditionForm = (typeof FORMS)[number];

export type ShapeResult =
  | { readonly ok: true; readonly form: PreconditionForm | "none" }
  | { readonly ok: false; readonly code: "INVALID_MESSAGE" };

const isSeq = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** A floor as it may arrive from a client: a seq, or the sentinel. */
const isFloor = (value: unknown): value is Floor => value === "none" || isSeq(value);

/** Has the authority's floor RISEN above what the client asserted? */
const floorRose = (asserted: number, current: number): boolean => current > asserted;

/**
 * The grammar half: which form is present, and is it well formed?
 *
 * Reads no state, so it is safe to run before the grant — and must be, so a
 * malformed frame is refused without anything being looked up. §9: "at most
 * one precondition is present, and a frame carrying two is `INVALID_MESSAGE`
 * at §7's grammar step, before any state is touched. The code has to be
 * stated because both alternative readings are wrong: evaluating one and
 * ignoring the other silently drops an assertion the client believed it made,
 * and evaluating both conjunctively invents a predicate no rule defines."
 */
export function preconditionShape(body: Record<string, unknown>): ShapeResult {
  const present = FORMS.filter((form) => body[form] !== undefined);
  if (present.length > 1) return { ok: false, code: "INVALID_MESSAGE" };
  if (present.length === 0) return { ok: true, form: "none" };
  const form = present[0]!;
  const asserted = body[form];
  // `if_absent` quotes a FLOOR, which may legitimately be the sentinel on the
  // wire. The other two quote a seq.
  const wellTyped = form === "if_absent" ? isFloor(asserted) : isSeq(asserted);
  if (!wellTyped) return { ok: false, code: "INVALID_MESSAGE" };
  return { ok: true, form };
}

/**
 * The stateful half: does the assertion hold against the path?
 *
 * Runs AFTER the grant and the lease. It re-uses `preconditionShape` rather
 * than re-checking the same rule, so there is one copy of it.
 */
export function evaluatePrecondition(
  body: Record<string, unknown>,
  at: PathState,
  floor: Floor,
): PreconditionResult {
  const shape = preconditionShape(body);
  if (!shape.ok) return shape;
  if (shape.form === "none") return { ok: true };

  const form = shape.form;
  const asserted = body[form];

  // A conflict always carries all four fields. `detail` "is not a place to
  // hide a field the error's own definition requires".
  const refuse = (expected: number): PreconditionResult => ({
    ok: false,
    code: "CONFLICT",
    conflict: {
      expected_seq: expected,
      actual_seq: at.state === "absent" ? 0 : at.seq,
      retention_floor: floor,
      actual_state: at.state,
    },
  });

  if (form === "if_absent") {
    // "an authority whose `retention_floor` is `"none"` MUST refuse every
    // absence assertion regardless of what the client quoted". The
    // client-side MUST not to construct one fences nothing on its own: an old
    // or careless client sends it, and the three-term re-check would
    // otherwise pass and resurrect a deliberate delete.
    if (floor === "none") return refuse(0);
    // A client that quotes the sentinel is telling the authority it read a
    // floor that "can answer about nothing, ever" — so its absence
    // observation carries no information, and the assertion it built on that
    // observation cannot be satisfied by anyone.
    //
    // The documents do not cover this combination. §9 puts a MUST on the
    // CLIENT ("MUST NOT construct an absence assertion") and a MUST on an
    // authority whose OWN floor is the sentinel, and the case left over is a
    // careless client meeting a numeric-floored authority. Read literally the
    // staleness test would pass it, since 40 is not "above" the top of the
    // order — which is the fail-OPEN direction the sentinel exists to close,
    // and §9's own argument for the authority-side MUST is that a client-side
    // MUST alone fences nothing. Refusing is the same argument, one party
    // along.
    if (asserted === "none") return refuse(0);
    // Absence is the WEAKER predicate and is weak in exactly the direction
    // that reverts a deliberate delete, so a tombstone refuses as surely as a
    // live row does.
    if (at.state !== "absent") return refuse(0);
    // Absence holds; the remaining question is whether it was manufactured
    // since the client looked.
    if (floorRose(asserted as number, floor)) return refuse(0);
    return { ok: true };
  }

  if (form === "if_match") {
    // A tombstoned path is absent to every intermediary, so it can never
    // satisfy an assertion about a live row, however the seq lines up.
    if (at.state === "live" && at.seq === asserted) return { ok: true };
    return refuse(asserted as number);
  }

  // if_tombstone
  if (at.state === "tombstone" && at.seq === asserted) return { ok: true };
  return refuse(asserted as number);
}
