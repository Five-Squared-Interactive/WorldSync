// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The load test's own test. `bin/load.mjs` fills a standing room with
 * visitors that come, go and drop at random, and says whether the room
 * held. The sizes that mean something run on a machine set aside for it
 * (the `sync-load` workflow); here it is run small, to hold what it
 * measures: that it passes a room that holds, counts a full room's
 * refusals without calling them failures, and FAILS a room that does not
 * hold. A load test that cannot fail says nothing when it passes.
 *
 * Needs the built package (`dist/`), as the bins do.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error a script, with no types of its own
import { ROOM_CAP, ROOM_SEATS, runCrowd, startRoom } from "../../bin/load.mjs";
import { ROSTER_CAP } from "../../src/roster.js";

describe("the load test (#1058)", () => {
  it("knows the room's cap as the engine has it", () => {
    expect(ROOM_CAP).toBe(ROSTER_CAP);
    // The room is one entry of its own roster, so one fewer visitor is seated than the cap.
    expect(ROOM_SEATS).toBe(ROSTER_CAP - 1);
  });

  it("a small crowd coming, going and dropping: everyone left agrees on who is here, and the room's cost is reported", async () => {
    const room = await startRoom();
    try {
      const r = await runCrowd({ url: room.url, visitors: 8, seconds: 3, leavePerMinute: 20, dropPerMinute: 20, settleMs: 4_000, lateMs: 2_000, measure: room.measure });
      expect(r.firstErrors).toEqual([]);
      expect(r.pass).toBe(true);
      expect(r.present).toBe(8);
      expect(r.rosterAgrees).toBe(true);
      // The crowd did come and go: more joins than visitors.
      expect(r.joins).toBeGreaterThan(8);
      expect(r.leaves + r.drops).toBe(r.joins - 8);
      expect(r.receivedPerSecond).toBeGreaterThan(0);
      expect(r.room.rssMB).toBeGreaterThan(0);
      expect(r.room.connectionsAtEnd).toBe(8);
    } finally {
      await room.stop();
    }
  }, 30_000);

  it("more visitors than the room seats: the cap are in, the rest are refused as full, and that is a pass", async () => {
    const room = await startRoom();
    try {
      const r = await runCrowd({ url: room.url, visitors: ROOM_SEATS + 6, seconds: 2, poseHz: 1, leavePerMinute: 0, dropPerMinute: 0, settleMs: 500, lateMs: 5_000, measure: room.measure });
      expect(r.firstErrors).toEqual([]);
      expect(r.present).toBe(ROOM_SEATS);
      expect(r.refusedFull).toBe(6);
      expect(r.pass).toBe(true);
    } finally {
      await room.stop();
    }
  }, 30_000);

  it("a room that goes away under the crowd FAILS the run, and says what it saw", async () => {
    const room = await startRoom();
    let stopped = false;
    setTimeout(() => {
      stopped = true;
      void room.stop();
    }, 1_500);
    const r = await runCrowd({ url: room.url, visitors: 6, seconds: 3, leavePerMinute: 0, dropPerMinute: 0, settleMs: 500, lateMs: 5_000 });
    expect(stopped).toBe(true);
    expect(r.pass).toBe(false);
    expect(r.unexpectedCloses).toBe(6);
    expect(r.present).toBe(0);
    expect(r.firstErrors.join(" ")).toMatch(/was closed by the room/);
  }, 30_000);
});
