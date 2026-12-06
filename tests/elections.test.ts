// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Whole elections, end to end in memory: real clients, real authorities, the
 * real candidacy timer and the real assumption path, with only the clock,
 * the delivery and the liveness verdicts scripted (support/electionHarness).
 *
 * The acceptance line this answers: "A deterministic multi-elector in-memory
 * harness converges two same-epoch claimants in one observation."
 */
import { describe, expect, it } from "vitest";
import { electionRoom, type ElectionRoom } from "./support/electionHarness.js";
import { STAGGER_STEP_MS } from "../src/candidacy.js";

/** Ann, Bo and Cy in the origin's room: members 1, 2 and 3. */
function room(latencyMs = 0): ElectionRoom {
  const r = electionRoom({ latencyMs });
  r.join("ann", "bo", "cy");
  return r;
}

describe("a whole election, in memory (#277)", () => {
  it("two claimants at the same epoch converge in one observation each, on the lower rank", () => {
    // Claims take longer to cross than one stagger step, so Bo's timer fires before Ann's claim reaches him.
    const r = room(STAGGER_STEP_MS + 100);
    r.crash(r.origin);
    for (const name of ["ann", "bo", "cy"]) r.verdict(name);
    r.settle();

    // Both claimed at epoch 1: a real same-epoch contest.
    expect(r.claims.filter((c) => c.endsWith("/1") || c.endsWith("/2"))).toEqual(["ann:1/1", "bo:1/2"]);
    // One observation each settles it: Bo stands down on Ann's claim, Ann holds on Bo's.
    expect(r.observations("bo")[0]).toBe("demote");
    expect(r.observations("ann")[0]).toBe("hold");
    expect(r.authorities()).toEqual(["ann"]);
    // Everyone is seated at Ann, under their own member ids, and the dead origin is gone from the room.
    expect(r.seats()).toEqual({ ann: "ann", bo: "ann", cy: "ann" });
    expect(r.rosterAt("ann")).toEqual([1, 2, 3]);
    expect(r.memberOf("bo")).toBe(2);
    expect(r.memberOf("cy")).toBe(3);
  });

  it("with claims quicker than the stagger, only the next in line claims, and the others never do", () => {
    const r = room(10);
    r.crash(r.origin);
    for (const name of ["cy", "bo", "ann"]) r.verdict(name);
    r.settle();
    expect(r.claims).toEqual(["ann:1/1"]);
    expect(r.authorities()).toEqual(["ann"]);
    expect(r.seats()).toEqual({ ann: "ann", bo: "ann", cy: "ann" });
    expect(r.rosterAt("ann")).toEqual([1, 2, 3]);
  });

  it("a verdict that reaches only one peer is enough: the rest follow its claim", () => {
    const r = room(10);
    r.crash(r.origin);
    r.verdict("cy");
    r.settle();
    expect(r.authorities()).toEqual(["cy"]);
    expect(r.seats()).toEqual({ ann: "cy", bo: "cy", cy: "cy" });
    expect(r.rosterAt("cy")).toEqual([1, 2, 3]);
  });

  it("rank wins over designation: the peer the handoff missed deposes the successor it named", () => {
    const r = room(50);
    // The origin cannot reach Ann, so it names Bo, and Ann never hears it. Ann's own verdict makes her claim.
    r.handOff(r.origin, "ann");
    r.verdict("ann");
    r.settle();
    expect(r.claims).toEqual(["bo:1/2", "ann:1/1"]);
    expect(r.observations("bo")[0]).toBe("demote");
    expect(r.authorities()).toEqual(["ann"]);
    expect(r.seats()).toEqual({ ann: "ann", bo: "ann", cy: "ann" });
    expect(r.rosterAt("ann")).toEqual([1, 2, 3]);
  });

  it("a graceful handoff with nobody racing it is one claim, and the room re-forms around the successor", () => {
    const r = room(10);
    r.handOff(r.origin);
    r.settle();
    expect(r.claims).toEqual(["ann:1/1"]);
    expect(r.seats()).toEqual({ ann: "ann", bo: "ann", cy: "ann" });
    expect(r.rosterAt("ann")).toEqual([1, 2, 3]);
  });

  it("is deterministic: the same script gives the same claims and the same seats", () => {
    const run = () => {
      const r = room(STAGGER_STEP_MS + 100);
      r.crash(r.origin);
      for (const name of ["ann", "bo", "cy"]) r.verdict(name);
      r.settle();
      return { claims: [...r.claims], seats: r.seats(), at: r.now() };
    };
    expect(run()).toEqual(run());
  });
});
