#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

// A standing room in a process of its own, for the load test (load.mjs): the
// same host bin/instance.mjs runs, on a port the system picks. Forked, so
// what the room costs is measured apart from the crowd that fills it. It
// tells its parent its port once it listens, and its memory and processor
// time whenever it is asked.

import { WebSocketServer } from "ws";
import { createInstanceHost } from "../dist/hosts/instance.js";

const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
const room = createInstanceHost({
  server,
  session: "load",
  snapshotFrom: "https://example.invalid/world/index.veml",
});

server.on("listening", () => {
  process.send?.({ type: "listening", port: server.address().port });
});

process.on("message", (message) => {
  if (message?.type === "measure") {
    const cpu = process.cpuUsage();
    process.send?.({
      type: "measured",
      rssBytes: process.memoryUsage().rss,
      heapBytes: process.memoryUsage().heapUsed,
      cpuMicros: cpu.user + cpu.system,
      connections: room.connections(),
      roster: room.roster().length,
    });
  } else if (message?.type === "stop") {
    room.close();
    server.close(() => process.exit(0));
    // A socket that will not close does not keep the process.
    setTimeout(() => process.exit(0), 1_000).unref();
  }
});
