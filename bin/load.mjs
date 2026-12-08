#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

// worldsync-load — fill a standing room with visitors and see whether it
// holds. Each visitor is the engine's own client on a real WebSocket: it
// joins, says where it is ten times a second, and at random leaves, drops
// without a word, and comes back. The run passes when everyone still there
// at the end sees exactly the others still there, and what each said reached
// the others soon enough.
//
//   worldsync-load --visitors 16,32,63 --seconds 30
//   worldsync-load --url wss://room.example/ --visitors 32 --seconds 60
//
// With no --url it starts a room of its own in a second process and reports
// what that process cost per visitor. With --url it fills the room at that
// address and can say nothing of the room's own cost.
//
// Prints one JSON line per size, then a table. Exit status 1 when a size
// that was required to pass (--must-pass, default: all up to the room's
// cap) did not.

import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createClient } from "../dist/src/client.js";

/** What one room seats (the engine's roster cap); past it a visitor is refused, which is not a failure. */
export const ROOM_CAP = 64;
/** How many of those are visitors: the room itself is one entry of its own roster. */
export const ROOM_SEATS = ROOM_CAP - 1;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start a room in a process of its own. */
export async function startRoom() {
  const child = fork(fileURLToPath(new URL("./load-room.mjs", import.meta.url)), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const port = await new Promise((resolve, reject) => {
    child.once("message", (m) => (m?.type === "listening" ? resolve(m.port) : reject(new Error("the room did not say where it listens"))));
    child.once("exit", (code) => reject(new Error(`the room exited (${code}) before it listened`)));
  });
  const measure = () =>
    new Promise((resolve) => {
      const on = (m) => {
        if (m?.type !== "measured") return;
        child.off("message", on);
        resolve(m);
      };
      child.on("message", on);
      child.send({ type: "measure" });
    });
  const stop = () =>
    new Promise((resolve) => {
      child.once("exit", () => resolve());
      child.send({ type: "stop" });
    });
  return { url: `ws://127.0.0.1:${port}/`, measure, stop };
}

const percentile = (sorted, p) => (sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]);

/**
 * One size of crowd against the room at `url`.
 *
 * `leavePerMinute` and `dropPerMinute` are, per visitor, how often it leaves saying so and how often its
 * connection is cut without a word; either way it comes back one to three seconds later as a new visitor.
 * `random` is the source of chance, so a test can fix it.
 */
export async function runCrowd({
  url,
  visitors,
  seconds,
  poseHz = 10,
  leavePerMinute = 2,
  dropPerMinute = 2,
  settleMs = 4_000,
  lateMs = 250,
  random = Math.random,
  measure,
}) {
  const startedAt = performance.now();
  const lateness = [];
  const counts = { sent: 0, received: 0, joins: 0, leaves: 0, drops: 0, refusedFull: 0, errors: 0, unexpectedCloses: 0 };
  const errors = [];
  let churning = true;
  /** The run is over: nobody comes back any more. */
  let over = false;

  /** One visitor: connected, seated or refused, saying where it is until it goes. */
  const visitor = (index) => {
    const v = { index, client: null, socket: null, seated: false, refused: false, gone: false, timer: null, member: undefined };
    const connect = () => {
      v.client = createClient({ credential: "public", tag: `v${index}` });
      v.seated = false;
      v.refused = false;
      v.gone = false;
      const socket = new WebSocket(url);
      v.socket = socket;
      socket.on("open", () => socket.send(v.client.hello()));
      socket.on("message", (data) => {
        if (socket !== v.socket) return;
        for (const event of v.client.receive(data.toString())) {
          if (event.kind === "welcomed") {
            v.seated = true;
            v.member = event.member;
            counts.joins += 1;
          } else if (event.kind === "denied") {
            v.refused = true;
            if (event.code === "SESSION_FULL") counts.refusedFull += 1;
            else {
              counts.errors += 1;
              errors.push(`v${index} refused: ${event.code}`);
            }
          } else if (event.kind === "transform") {
            counts.received += 1;
            // What it carries: when it was said, by this process's own clock.
            lateness.push(performance.now() - startedAt - event.position.x);
          } else if (event.kind === "notice") {
            counts.errors += 1;
            if (errors.length < 20) errors.push(`v${index} notice: ${event.code}${event.detail ? ` ${event.detail}` : ""}`);
          }
        }
      });
      socket.on("error", (err) => {
        if (socket !== v.socket || v.gone) return;
        counts.errors += 1;
        if (errors.length < 20) errors.push(`v${index} socket: ${err.message}`);
      });
      socket.on("close", () => {
        if (socket !== v.socket || v.gone) return;
        // Nobody asked this connection to close.
        if (v.seated) {
          counts.unexpectedCloses += 1;
          if (errors.length < 20) errors.push(`v${index} was closed by the room`);
        }
        v.seated = false;
      });
    };
    const go = (how) => {
      if (v.gone || v.socket === null) return;
      v.gone = true;
      const was = v.socket;
      const seated = v.seated;
      v.seated = false;
      try {
        if (how === "leave") {
          if (seated) was.send(v.client.bye());
          was.close();
          counts.leaves += 1;
        } else {
          was.terminate();
          counts.drops += 1;
        }
      } catch {
        /* already gone */
      }
      // It comes back, as a new visitor, even when the coming and going has stopped meanwhile: the count at the
      // end is of everyone.
      setTimeout(() => !over && connect(), 1_000 + random() * 2_000);
    };
    connect();
    const everyMs = 1_000 / poseHz;
    v.timer = setInterval(() => {
      if (!v.seated || v.gone || v.socket?.readyState !== WebSocket.OPEN) return;
      if (churning) {
        const chance = everyMs / 60_000;
        const roll = random();
        if (roll < leavePerMinute * chance) return go("leave");
        if (roll < (leavePerMinute + dropPerMinute) * chance) return go("drop");
      }
      const frame = v.client.transform({ position: { x: performance.now() - startedAt, y: index, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } });
      if (frame === null) return;
      v.socket.send(frame);
      counts.sent += 1;
    }, everyMs);
    return v;
  };

  const before = measure ? await measure() : null;
  const crowd = [];
  // Arriving over two seconds, as a crowd does, not in one instant.
  for (let i = 0; i < visitors; i += 1) {
    crowd.push(visitor(i));
    await sleep(Math.min(50, 2_000 / visitors));
  }
  await sleep(seconds * 1_000);
  const during = measure ? await measure() : null;
  // What was said and heard in the measured time, apart from the arriving before it and the settling after.
  const saidFor = (performance.now() - startedAt) / 1_000;
  const said = { sent: counts.sent, received: counts.received };

  // The crowd stops coming and going, anyone on their way back is waited for, and then everyone is asked who is here.
  churning = false;
  await sleep(settleMs);
  for (const v of crowd) clearInterval(v.timer);
  await sleep(500);
  const present = crowd.filter((v) => v.seated && !v.gone);
  const tagsOf = (v) =>
    v.client
      .roster()
      .map((e) => e.tag)
      .filter((t) => typeof t === "string" && /^v\d+$/.test(t))
      .sort();
  const expected = present.map((v) => `v${v.index}`).sort();
  const disagreeing = present.filter((v) => JSON.stringify(tagsOf(v)) !== JSON.stringify(expected));
  if (disagreeing.length > 0 && errors.length < 20) {
    const v = disagreeing[0];
    const seen = new Set(tagsOf(v));
    const want = new Set(expected);
    errors.push(
      `v${v.index} sees ${seen.size} where ${want.size} are: missing ${expected.filter((t) => !seen.has(t)).slice(0, 5).join(",") || "none"}, extra ${[...seen].filter((t) => !want.has(t)).slice(0, 5).join(",") || "none"}`,
    );
  }
  const after = measure ? await measure() : null;
  over = true;
  for (const v of crowd) {
    v.gone = true;
    try {
      v.socket?.terminate();
    } catch {
      /* already gone */
    }
  }

  lateness.sort((a, b) => a - b);
  const p95 = percentile(lateness, 95);
  const expectedSeated = Math.min(visitors, ROOM_SEATS);
  const result = {
    visitors,
    seconds,
    present: present.length,
    expectedPresent: expectedSeated,
    rosterAgrees: disagreeing.length === 0,
    disagreeing: disagreeing.length,
    refusedFull: counts.refusedFull,
    joins: counts.joins,
    leaves: counts.leaves,
    drops: counts.drops,
    sentPerSecond: Math.round(said.sent / saidFor),
    receivedPerSecond: Math.round(said.received / saidFor),
    latenessMs: {
      p50: percentile(lateness, 50) === null ? null : Math.round(percentile(lateness, 50)),
      p95: p95 === null ? null : Math.round(p95),
      p99: percentile(lateness, 99) === null ? null : Math.round(percentile(lateness, 99)),
      max: lateness.length === 0 ? null : Math.round(lateness[lateness.length - 1]),
    },
    unexpectedCloses: counts.unexpectedCloses,
    errors: counts.errors,
    firstErrors: errors.slice(0, 8),
    room:
      before && during
        ? {
            rssMB: Math.round((during.rssBytes / 1048576) * 10) / 10,
            rssPerVisitorKB: during.connections > 0 ? Math.round((during.rssBytes - before.rssBytes) / during.connections / 1024) : null,
            // Processor time the room used over the run, as a share of one core.
            cpuShareOfOneCore: Math.round(((during.cpuMicros - before.cpuMicros) / 1e6 / (seconds + 2)) * 100) / 100,
            connectionsAtEnd: after?.connections ?? null,
          }
        : null,
  };
  // Passing: everyone who could be seated is, they agree on who is here, nothing was closed or refused that should
  // not have been, and nineteen in twenty of what was said arrived within `lateMs`.
  result.pass =
    result.rosterAgrees &&
    result.present === expectedSeated &&
    result.unexpectedCloses === 0 &&
    result.errors === 0 &&
    (visitors < 2 || (p95 !== null && p95 <= lateMs));
  return result;
}

const invoked = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (invoked) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
  };
  const sizes = arg("visitors", "16,32,63")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  const seconds = Number(arg("seconds", "30"));
  const lateMs = Number(arg("late-ms", "250"));
  const mustPass = Number(arg("must-pass", String(ROOM_SEATS)));
  const url = arg("url", "");
  const results = [];
  for (const visitors of sizes) {
    // A fresh room for each size, so one size's ghosts are never the next one's.
    const room = url ? null : await startRoom();
    try {
      const result = await runCrowd({ url: url || room.url, visitors, seconds, lateMs, ...(room ? { measure: room.measure } : {}) });
      results.push(result);
      console.log(JSON.stringify(result));
    } finally {
      await room?.stop();
    }
  }
  console.log("");
  console.log("visitors  present  agree  refused  recv/s   p50   p95   p99    max  room MB  KB/visitor  room cpu  pass");
  for (const r of results) {
    const cell = (v, w) => String(v ?? "-").padStart(w);
    console.log(
      `${cell(r.visitors, 8)}${cell(r.present, 9)}${cell(r.rosterAgrees ? "yes" : "NO", 7)}${cell(r.refusedFull, 9)}${cell(r.receivedPerSecond, 8)}${cell(r.latenessMs.p50, 6)}${cell(r.latenessMs.p95, 6)}${cell(r.latenessMs.p99, 6)}${cell(r.latenessMs.max, 7)}${cell(r.room?.rssMB, 9)}${cell(r.room?.rssPerVisitorKB, 12)}${cell(r.room?.cpuShareOfOneCore, 10)}${cell(r.pass ? "yes" : "NO", 6)}`,
    );
  }
  const failed = results.filter((r) => !r.pass && r.visitors <= mustPass);
  if (failed.length > 0) {
    console.error(`\nFAILED at ${failed.map((r) => r.visitors).join(", ")} visitors (required to pass up to ${mustPass}).`);
    process.exit(1);
  }
}
