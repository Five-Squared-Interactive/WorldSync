// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Preconditions on `op/submit`, and the four-field conflict.
 *
 * §9 gives three forms and allows exactly one: `if_match`, `if_absent`,
 * `if_tombstone`. "**at most one precondition is present, and a frame
 * carrying two is `INVALID_MESSAGE`** at §7's grammar step, before any state
 * is touched. The code has to be stated because both alternative readings are
 * wrong: evaluating one and ignoring the other silently drops an assertion the
 * client believed it made, and evaluating both conjunctively invents a
 * predicate no rule defines."
 *
 * The refusal shape is where the subtlety lives. `conflict` is
 * `{ expected_seq, actual_seq, retention_floor, actual_state }` and MUST
 * accompany `CONFLICT`, and §9 argues each field into existence:
 *
 * - **`expected_seq` is `0` for an absence assertion** — "a written path's
 *   seq is ≥ 1, so `0` is this design's spelling of 'nothing here'".
 * - **`actual_state` is required, not decorative.** Without it the triple
 *   cannot encode the branch the tombstone clause exists for: "a retained
 *   tombstone at seq 50 under an unmoved floor must refuse the assertion, and
 *   `{ 0, 50, 40 }` reads as a LIVE row at 50 when there is none, while
 *   `{ 0, 0, 40 }` matches no branch at all."
 * - **`retention_floor` is what makes a refused absence distinguishable**:
 *   "`actual_seq: 0` with a floor above the one the tag quoted means the
 *   write was refused for staleness, not because the path is occupied — the
 *   one case where absence holds and the write still fails. Without it a
 *   client re-reads, sees the same absence, retries, and loops forever."
 *
 * And the sentinel: `"none"` is a value of the floor type everywhere a floor
 * is carried, and "anywhere a rule compares a floor, `"none"` is the TOP of
 * the order, above every seq". An authority whose floor is `"none"` **MUST
 * refuse every absence assertion regardless of what the client quoted** —
 * both halves needed, because "`if_absent: "none"` is a well-formed field, an
 * old or careless client sends it, and the three-term re-check would
 * otherwise PASS … resurrecting a deliberate delete".
 */
import { describe, expect, it } from "vitest";
import { evaluatePrecondition, type PathState } from "../src/preconditions.js";

const live = (seq: number): PathState => ({ state: "live", seq });
const tomb = (seq: number): PathState => ({ state: "tombstone", seq });
const absent: PathState = { state: "absent", seq: 0 };

const check = (body: Record<string, unknown>, at: PathState, floor: number | "none" = 40) =>
  evaluatePrecondition(body, at, floor);

describe("at most one precondition (#124)", () => {
  it("accepts a submission carrying none, which is last-write-wins", () => {
    // §4.4, Tier 1: "concurrent writes to unleased state resolve
    // last-write-wins". An unconditioned op is the ordinary case, not a
    // degenerate one.
    expect(check({}, live(7))).toEqual({ ok: true });
  });

  it("refuses two with INVALID_MESSAGE, before touching any state", () => {
    const pairs: Record<string, unknown>[] = [
      { if_match: 7, if_absent: 40 },
      { if_match: 7, if_tombstone: 5 },
      { if_absent: 40, if_tombstone: 5 },
      { if_match: 7, if_absent: 40, if_tombstone: 5 },
    ];
    for (const body of pairs) {
      const r = check(body, live(7));
      expect(r.ok, JSON.stringify(body)).toBe(false);
      if (!r.ok) expect(r.code).toBe("INVALID_MESSAGE");
    }
  });

  it("carries no conflict body on INVALID_MESSAGE, because nothing was compared", () => {
    // A conflict describes what is at the path. A frame refused at the
    // grammar step never looked, and reporting a state it did not read would
    // be an answer the authority did not compute.
    const r = check({ if_match: 7, if_absent: 40 }, live(7));
    expect(r.ok).toBe(false);
    if (!r.ok) expect("conflict" in r).toBe(false);
  });

  it("treats an ill-typed precondition as INVALID_MESSAGE rather than ignoring it", () => {
    // Silently dropping an assertion the client believed it made is the first
    // of the two wrong readings §9 names.
    for (const body of [{ if_match: "7" }, { if_match: 1.5 }, { if_absent: true }, { if_tombstone: null }]) {
      const r = check(body, live(7));
      expect(r.ok, JSON.stringify(body)).toBe(false);
      if (!r.ok) expect(r.code).toBe("INVALID_MESSAGE");
    }
  });

  it("accepts `if_absent: \"none\"` as well-formed, and refuses it later on its merits", () => {
    // The sentinel is a value of the floor TYPE. It is not a grammar error —
    // §9 says an old or careless client sends it — so it must reach the
    // absence rule, which refuses it.
    const r = check({ if_absent: "none" }, absent, 40);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("CONFLICT");
  });
});

describe("if_match — the path's seq as the client last saw it (#124)", () => {
  it("passes on a live row at exactly that seq", () => {
    expect(check({ if_match: 7 }, live(7))).toEqual({ ok: true });
  });

  it("refuses a live row at another seq, and calls it displacement", () => {
    // §9: `"live"` is displacement — "re-read and decide".
    const r = check({ if_match: 7 }, live(9), 40);
    expect(r).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 7, actual_seq: 9, retention_floor: 40, actual_state: "live" },
    });
  });

  it("refuses a tombstone and names it, so the client can quote it in if_tombstone", () => {
    // The branch that needs `actual_state`: `{ 7, 50, 40 }` without the state
    // reads as a LIVE row at 50 when there is none.
    const r = check({ if_match: 7 }, tomb(50), 40);
    expect(r).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 7, actual_seq: 50, retention_floor: 40, actual_state: "tombstone" },
    });
  });

  it("refuses an absent path with the branch §9 calls UNANSWERABLE", () => {
    // "With `if_match` (`expected_seq` non-zero) it means the seq the client
    // quoted is not there and cannot be recovered — reaped, or never written
    // — which is unanswerable: stop and surface, never retry. That branch had
    // no encoding before `actual_state` existed, and the natural reading
    // routed it into the staleness retry, which would loop forever against a
    // path whose answer is gone."
    const r = check({ if_match: 7 }, absent, 40);
    expect(r).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 7, actual_seq: 0, retention_floor: 40, actual_state: "absent" },
    });
  });

  it("never treats if_match as satisfiable by a tombstone, however the seq lines up", () => {
    // "`if_match` … addresses a LIVE row and nothing else: a tombstoned path
    // is absent to every intermediary".
    const r = check({ if_match: 50 }, tomb(50), 40);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.conflict?.actual_state).toBe("tombstone");
  });
});

describe("if_absent — no live row, no tombstone, and the floor unmoved (#124)", () => {
  it("passes when the path is absent and the floor is the one the client read", () => {
    expect(check({ if_absent: 40 }, absent, 40)).toEqual({ ok: true });
  });

  it("quotes expected_seq as 0, this design's spelling of 'nothing here'", () => {
    const r = check({ if_absent: 40 }, live(9), 40);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.conflict?.expected_seq).toBe(0);
  });

  it("refuses a live row at the path", () => {
    expect(check({ if_absent: 40 }, live(9), 40)).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 0, actual_seq: 9, retention_floor: 40, actual_state: "live" },
    });
  });

  it("refuses a RETAINED TOMBSTONE, which is the whole point of the clause", () => {
    // "The tombstone clause is not a detail: 'the path is absent' is the
    // weaker predicate, and it is weaker in exactly the direction that lets a
    // re-submission revert a deliberate delete."
    expect(check({ if_absent: 40 }, tomb(50), 40)).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 0, actual_seq: 50, retention_floor: 40, actual_state: "tombstone" },
    });
  });

  it("refuses for STALENESS when the floor has moved above the quoted one", () => {
    // Absence holds and the write still fails: "reaping bumps no `seq` and so
    // fences nothing on its own: a reap between the client's read and its
    // submit would otherwise let absence pass and silently revert a foreign
    // delete." The reported floor is the CURRENT one, which is what lets a
    // client tell this from an occupied path.
    expect(check({ if_absent: 40 }, absent, 4200)).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 0, actual_seq: 0, retention_floor: 4200, actual_state: "absent" },
    });
  });

  it("passes when the floor moved DOWN or stayed put, since only a rise fences", () => {
    // The refusal is "a floor above the one asserted". A floor that did not
    // rise has manufactured no absence since the client looked.
    expect(check({ if_absent: 40 }, absent, 40)).toEqual({ ok: true });
    expect(check({ if_absent: 40 }, absent, 10)).toEqual({ ok: true });
  });

  it("refuses EVERY absence assertion when the authority's own floor is \"none\"", () => {
    // §9, as a MUST, and both halves are needed: "`if_absent: \"none\"` is a
    // well-formed field, an old or careless client sends it, and the
    // three-term re-check would otherwise PASS — no live row, no tombstone
    // (this runtime keeps none), quoted floor unchanged — resurrecting a
    // deliberate delete. A client-side MUST alone fences nothing."
    for (const quoted of [40, 0, "none"]) {
      const r = check({ if_absent: quoted }, absent, "none");
      expect(r.ok, String(quoted)).toBe(false);
      if (!r.ok) expect(r.conflict?.retention_floor).toBe("none");
    }
  });

  it("treats \"none\" as the TOP of the order, above every seq", () => {
    // "Anywhere a rule compares a floor, `\"none\"` is the TOP of the order,
    // above every seq." A client quoting the sentinel against a numeric floor
    // is asserting a floor ABOVE the authority's, which has not risen — but
    // the client should never have constructed it, and the authority answers
    // on its own floor either way.
    expect(check({ if_absent: "none" }, absent, 40).ok).toBe(false);
    expect(check({ if_absent: 40 }, absent, "none").ok).toBe(false);
  });
});

describe("if_tombstone — writing over a delete, as an informed choice (#124)", () => {
  it("passes on the tombstone whose seq the client named", () => {
    // §9: `"tombstone"` "is a deliberate delete whose seq the client may quote
    // in `if_tombstone` to revert as an informed choice".
    expect(check({ if_tombstone: 50 }, tomb(50))).toEqual({ ok: true });
  });

  it("refuses a tombstone at a different seq", () => {
    const r = check({ if_tombstone: 50 }, tomb(51), 40);
    expect(r).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 50, actual_seq: 51, retention_floor: 40, actual_state: "tombstone" },
    });
  });

  it("refuses a live row — the delete the client meant to revert is gone", () => {
    expect(check({ if_tombstone: 50 }, live(60), 40)).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 50, actual_seq: 60, retention_floor: 40, actual_state: "live" },
    });
  });

  it("refuses an absent path, because a reaped tombstone cannot be reverted knowingly", () => {
    expect(check({ if_tombstone: 50 }, absent, 4200)).toEqual({
      ok: false,
      code: "CONFLICT",
      conflict: { expected_seq: 50, actual_seq: 0, retention_floor: 4200, actual_state: "absent" },
    });
  });
});

describe("the conflict body is complete, always (#124)", () => {
  it("carries all four fields on every CONFLICT, never three", () => {
    // "`conflict` is `{ expected_seq, actual_seq, retention_floor,
    // actual_state }` and MUST accompany `CONFLICT`" — and "the free-form
    // `detail` is not a place to hide a field the error's own definition
    // requires".
    const refusals = [
      check({ if_match: 7 }, live(9)),
      check({ if_match: 7 }, tomb(9)),
      check({ if_match: 7 }, absent),
      check({ if_absent: 40 }, live(9)),
      check({ if_absent: 40 }, tomb(9)),
      check({ if_absent: 40 }, absent, 4200),
      check({ if_absent: 40 }, absent, "none"),
      check({ if_tombstone: 5 }, live(9)),
      check({ if_tombstone: 5 }, tomb(9)),
      check({ if_tombstone: 5 }, absent),
    ];
    expect(refusals).toHaveLength(10);
    for (const r of refusals) {
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.code).toBe("CONFLICT");
      expect(Object.keys(r.conflict!).sort()).toEqual([
        "actual_seq",
        "actual_state",
        "expected_seq",
        "retention_floor",
      ]);
    }
  });
});
