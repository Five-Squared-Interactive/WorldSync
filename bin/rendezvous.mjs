#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

// worldsync-rendezvous — the rendezvous (protocol §4.2.1) on a plain
// WebSocket server: it introduces a joiner to the room's authority, which
// runs in the first visitor's tab. It runs no engine and keeps nothing but
// who is attached.
//
//   worldsync-rendezvous --port 8791
//
// A world names it with <synchronization-service type="worldsync"
// address="wss://…" id="main" session="<room>"/>, and every room is just a
// session name, so one rendezvous serves any number of worlds. No TLS here:
// terminate it in front of the process (a published page allows only wss:).

import { WebSocketServer } from "ws";
import { createRendezvous, DEFAULT_READMIT_MS } from "../dist/hosts/rendezvous.js";
import { createCloudflareRelay, DEFAULT_RELAY_TTL_SECONDS } from "../dist/hosts/relay.js";
import { createUrlAdmission } from "../dist/hosts/urlAdmission.js";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const port = Number(arg("port", "8791"));
const host = arg("host", "127.0.0.1");

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`error: --port must be 0..65535, got ${arg("port", "")}`);
  process.exit(2);
}

// The relay (protocol §4.2.1): a Cloudflare TURN key's id and API token,
// from the environment and never from an argument (arguments show in the
// process list). With both set, every hold and join carries short-lived
// relay credentials; with neither, none does; one without the other refuses
// to start rather than quietly run without the relay the operator meant.
const relayKeyId = process.env.TURN_KEY_ID ?? "";
const relayToken = process.env.TURN_KEY_API_TOKEN ?? "";
const relayTtl = Number(process.env.TURN_TTL_SECONDS ?? DEFAULT_RELAY_TTL_SECONDS);
if ((relayKeyId === "") !== (relayToken === "")) {
  console.error("error: set both TURN_KEY_ID and TURN_KEY_API_TOKEN for a relay, or neither");
  process.exit(2);
}
if (!Number.isFinite(relayTtl) || relayTtl < 60) {
  console.error(`error: TURN_TTL_SECONDS must be at least 60, got ${process.env.TURN_TTL_SECONDS}`);
  process.exit(2);
}
// Private sessions (protocol §4.2.1, *Admit*): a session whose name starts with --private-prefix is introduced only
// to an attacher whose credential --admit-url admits (a 204 to { session, credential }). Both or neither. Each
// member of one is asked about again every --readmit-seconds (*Staying admitted*), and removed when refused.
const privatePrefix = arg("private-prefix", "");
const admitUrl = arg("admit-url", "");
if ((privatePrefix === "") !== (admitUrl === "")) {
  console.error("error: set both --private-prefix and --admit-url for private sessions, or neither");
  process.exit(2);
}
const readmitSeconds = Number(arg("readmit-seconds", String(DEFAULT_READMIT_MS / 1000)));
if (!Number.isFinite(readmitSeconds) || readmitSeconds < 5) {
  console.error(`error: --readmit-seconds must be a number of at least 5, got ${arg("readmit-seconds", "")}`);
  process.exit(2);
}
const log = (line) => console.error(`[worldsync-rendezvous] ${line}`);
const relay = relayKeyId ? createCloudflareRelay({ keyId: relayKeyId, apiToken: relayToken, ttlSeconds: relayTtl, log }) : undefined;
const admit = privatePrefix ? createUrlAdmission({ prefix: privatePrefix, url: admitUrl }) : undefined;
const server = new WebSocketServer({ port, host });
const rendezvous = createRendezvous({
  server,
  log,
  ...(relay ? { relay } : {}),
  ...(admit ? { admit, isPrivate: (session) => session.startsWith(privatePrefix), readmitMs: readmitSeconds * 1000 } : {}),
});

server.on("listening", () => {
  const address = server.address();
  const bound = typeof address === "object" && address !== null ? address.port : port;
  console.log(`worldsync-rendezvous: listening at ws://${host}:${bound}/`);
  console.log(`  relay: ${relay ? `Cloudflare TURN key ${relayKeyId}, credentials live ${relayTtl} s` : "none (visitors on networks with no direct path are told so)"}`);
  console.log(`  private sessions: ${admit ? `"${privatePrefix}…", admitted by ${admitUrl}, each member asked about again every ${readmitSeconds} s` : "none (every session is introduced to anyone)"}`);
  console.log(`  declare it as: <synchronization-service type="worldsync" address="ws://${host}:${bound}/" id="main" session="<your room>"/>`);
});
server.on("error", (err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});

const stop = () => {
  rendezvous.close();
  server.close(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
