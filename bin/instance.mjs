#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

// worldsync-instance — run the engine as a long-lived process on a plain
// WebSocket server. The ONE place in this package
// that imports `ws`, which is why `ws` is an optional peer dependency and
// not a dependency: the engine and its host adapter import nothing
// platform-bound; this script is the process that does.
//
//   worldsync-instance --port 8790 --session my-room \
//                      --snapshot-from http://localhost:5173/worlds/mine/index.veml
//
// Prints the address a world's <synchronization-service address="…"/>
// should name. No TLS here: terminate it in front of the process.
//
// --writer-credential-file <path> makes a room only one credential writes
// in (the file's contents, trimmed): every other member listens. A world's
// own service telling its changes uses it, so no visitor tells them for it.

import { readFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import { createInstanceHost, writerOnlyRoom } from "../dist/hosts/instance.js";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const port = Number(arg("port", "8790"));
const host = arg("host", "127.0.0.1");
const session = arg("session", "main");
const snapshotFrom = arg("snapshot-from", "");
// Behind a container or TLS the bind address (0.0.0.0, 127.0.0.1) is not the
// address a visitor reaches, and the printed declaration is the one line an
// operator copies into a world. This is the address it should carry.
const advertise = arg("advertise", "");
const writerFile = arg("writer-credential-file", "");

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`error: --port must be 0..65535, got ${arg("port", "")}`);
  process.exit(2);
}
if (!snapshotFrom) {
  console.error("error: --snapshot-from <url> is required — the world document a joiner fetches (§6)");
  process.exit(2);
}

let room = {};
if (writerFile) {
  try {
    room = writerOnlyRoom(readFileSync(writerFile, "utf8").trim());
  } catch (err) {
    console.error(`error: --writer-credential-file: ${err.message}`);
    process.exit(2);
  }
}

const server = new WebSocketServer({ port, host });
const instance = createInstanceHost({
  server,
  session,
  snapshotFrom,
  ...room,
  log: (line) => console.error(`[worldsync-instance] ${line}`),
});

server.on("listening", () => {
  const address = server.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;
  const reachable = advertise || `ws://${host}:${bound}/`;
  console.log(`worldsync-instance: session "${session}" at ws://${host}:${bound}/`);
  console.log(`  declare it as: <synchronization-service type="worldsync" address="${reachable}" id="main" session="${session}"/>`);
});
server.on("error", (err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});

const stop = () => {
  instance.close();
  server.close(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
