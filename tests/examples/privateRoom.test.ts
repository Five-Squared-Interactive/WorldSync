// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The private-room example (`examples/private-room/host.mjs`): the three jobs a
 * self-hosted world does for a room only its allow-list may enter. Its page and
 * document are behind a sign-in, it hands a signed-in visitor a short-lived
 * ticket for the room, and it answers the rendezvous's question about a ticket,
 * checking the list again as it answers.
 *
 * Driven over real HTTP, with a real rendezvous asking it through
 * `createUrlAdmission`, as `bin/rendezvous.mjs --private-prefix --admit-url`
 * does.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { PROTOCOL_VERSION } from "../../src/codec.js";
import { createRendezvous, type Rendezvous } from "../../hosts/rendezvous.js";
import { createUrlAdmission } from "../../hosts/urlAdmission.js";
// @ts-expect-error: the example is plain JavaScript, as a self-hoster would copy it.
import { createPrivateRoomHost } from "../../examples/private-room/host.mjs";

let dir: string;
let allowedFile: string;
let http: Server;
let base: string;
let wss: WebSocketServer;
let rendezvous: Rendezvous;
let rendezvousUrl: string;
let clock: number;
const sockets: WebSocket[] = [];

const allow = (people: Record<string, string>) => writeFileSync(allowedFile, JSON.stringify(people));
const basic = (name: string, password: string) => ({ authorization: `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}` });
const ALICE = basic("alice", "alice-password");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "private-room-"));
  allowedFile = join(dir, "allowed.json");
  allow({ alice: "alice-password", bob: "bob-password" });
  clock = Date.UTC(2026, 10, 13, 12, 0, 0);
  wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  rendezvousUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/`;
  const handler = createPrivateRoomHost({ allowedFile, key: "a-key-only-this-host-holds", rendezvous: rendezvousUrl, now: () => clock });
  http = createServer(handler);
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  rendezvous = createRendezvous({ server: wss as never, admit: createUrlAdmission({ prefix: "private.", url: `${base}/room-admit` }) });
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  rendezvous.close();
  await new Promise<void>((r) => wss.close(() => r()));
  await new Promise<void>((r) => http.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });
const ticketOf = async (headers: Record<string, string>) => (await (await get("/room-ticket", headers)).json()) as { ticket: string; session: string };

/** One hello to the real rendezvous: the first answer's type, and the close code if it closed. */
function attach(session: string, credential: unknown): Promise<{ type: string; code?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(rendezvousUrl);
    sockets.push(ws);
    let type = "";
    ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "session/hello", body: { v: PROTOCOL_VERSION, channels: ["presence"], credential, session } })));
    ws.on("message", (m) => {
      type ||= (JSON.parse(String(m)) as { type: string }).type;
      if (type === "rendezvous/hold" || type === "rendezvous/join") resolve({ type });
    });
    ws.on("close", (code) => resolve({ type, code }));
  });
}

describe("a self-hosted private room, by the example", () => {
  it("its page and document are only for those on the list, and name the room and where to get a ticket", async () => {
    for (const path of ["/", "/world.veml", "/room-ticket"]) {
      const nobody = await get(path);
      expect(nobody.status, path).toBe(401);
      expect(nobody.headers.get("www-authenticate"), path).toMatch(/^Basic /);
      expect((await get(path, basic("carol", "guess"))).status, path).toBe(401);
      expect((await get(path, basic("alice", "wrong"))).status, path).toBe(401);
    }
    const page = await (await get("/", ALICE)).text();
    expect(page).toContain('src="/world.veml"');
    expect(page).toContain('room-ticket="/room-ticket"');
    const doc = await (await get("/world.veml", ALICE)).text();
    expect(doc).toContain(`address="${rendezvousUrl}"`);
    expect(doc).toContain('session="private.example"');
  });

  it("a ticket goes to someone on the list, never cached, and lets them into the room through the real rendezvous", async () => {
    const res = await get("/room-ticket", ALICE);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { ticket, session } = (await res.json()) as { ticket: string; session: string };
    expect(session).toBe("private.example");
    expect(await attach(session, ticket)).toEqual({ type: "rendezvous/hold" });
    // The next one on the list is introduced to the first.
    expect(await attach(session, (await ticketOf(basic("bob", "bob-password"))).ticket)).toEqual({ type: "rendezvous/join" });
  });

  it("no ticket, a forged or altered one, or one for another room is refused", async () => {
    const { ticket, session } = await ticketOf(ALICE);
    for (const credential of ["public", "forged", `${ticket.slice(0, -2)}xx`, 42]) {
      expect(await attach(session, credential), String(credential)).toEqual({ type: "session/deny", code: 1008 });
    }
    expect((await fetch(`${base}/room-admit`, { method: "POST", body: JSON.stringify({ session: "private.other", credential: ticket }) })).status).toBe(403);
  });

  it("a ticket lapses after ten minutes, and someone taken off the list is not let back in on one they hold", async () => {
    const { ticket, session } = await ticketOf(ALICE);
    clock += 11 * 60_000;
    expect(await attach(session, ticket)).toEqual({ type: "session/deny", code: 1008 });
    clock -= 11 * 60_000;
    allow({ bob: "bob-password" });
    expect(await attach(session, ticket)).toEqual({ type: "session/deny", code: 1008 });
    expect((await get("/room-ticket", ALICE)).status).toBe(401);
  });

  // The rendezvous asks again about each member while they stay (protocol §4.2.1, Staying admitted).
  it("asked about a member already present, the list decides however old the ticket is", async () => {
    const { ticket, session } = await ticketOf(ALICE);
    const stillIn = async (): Promise<number> =>
      (await fetch(`${base}/room-admit`, { method: "POST", body: JSON.stringify({ session, credential: ticket, present: true }) })).status;
    clock += 3 * 60 * 60_000;
    expect(await stillIn()).toBe(204);
    allow({ bob: "bob-password" });
    expect(await stillIn()).toBe(403);
  });
});
