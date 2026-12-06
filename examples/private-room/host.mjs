#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A self-hosted world whose room only its allow-list may enter: the smallest
 * host that does the three jobs a private room needs, with no dependencies.
 *
 *   1. Sign-in. The page and the world document are only for people on the
 *      list. Here that is HTTP Basic against `allowed.json` (name to
 *      password), read on every request, so an edit takes effect at once.
 *      Put your own sign-in in its place: OIDC, a session cookie, anything
 *      that says who the visitor is.
 *   2. Tickets. `GET /room-ticket` gives a signed-in visitor a ticket for the
 *      room, good for ten minutes. The page names this path in its
 *      `room-ticket` attribute, and the shell asks for a fresh ticket each
 *      time it joins.
 *   3. Admission. The rendezvous, started with
 *      `--private-prefix private. --admit-url http://<this host>/room-admit`,
 *      POSTs `{ session, credential }` here before it lets anyone into a
 *      private room. A 204 admits; anything else refuses. The ticket is checked
 *      (signed here, for this room, not expired) and so is the list, again, so
 *      someone taken off it does not get back in on a ticket they still hold.
 *      The rendezvous asks again about every member while they stay, with
 *      `present: true`; then the list alone decides, so someone taken off it
 *      is removed within a minute and nobody is removed for a ticket's age.
 *
 * A ticket is opaque to the rendezvous and the shell: any format works, as
 * long as this host can tell its own from a forgery. This one is
 * `base64url(JSON).base64url(HMAC-SHA256)` with a key only this host holds.
 *
 * Run it:
 *   node bin/rendezvous.mjs --port 8791 --private-prefix private. \
 *     --admit-url http://127.0.0.1:8080/room-admit
 *   node examples/private-room/host.mjs --port 8080 --allowed allowed.json \
 *     --rendezvous ws://127.0.0.1:8791/ --shell <URL of webverse-boot.js>
 *
 * Serve it over HTTPS in practice: Basic sends the password with every
 * request.
 */
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TICKET_TTL_MS = 10 * 60_000;

const escapeAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sameText = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * The host as a request handler for `http.createServer`.
 *
 * @param {object} options
 * @param {string} options.allowedFile  JSON object of name to password: who may enter.
 * @param {string} options.key          The ticket-signing key. Keep it secret; changing it voids every ticket.
 * @param {string} options.rendezvous   The rendezvous's address, written into the world document.
 * @param {string} [options.room]       The room's name; it must start with the rendezvous's private prefix.
 * @param {string} [options.shell]      The shell's boot script URL, loaded by the page.
 * @param {() => number} [options.now]
 */
export function createPrivateRoomHost({ allowedFile, key, rendezvous, room = "private.example", shell, now = Date.now }) {
  const allowed = () => {
    try {
      const list = JSON.parse(readFileSync(allowedFile, "utf8"));
      return list && typeof list === "object" ? list : {};
    } catch {
      return {};
    }
  };

  /** The signed-in visitor's name, or null. */
  const visitorOf = (req) => {
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(req.headers.authorization ?? "");
    if (!m) return null;
    const decoded = Buffer.from(m[1], "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return null;
    const name = decoded.slice(0, colon);
    const password = allowed()[name];
    return typeof password === "string" && sameText(password, decoded.slice(colon + 1)) ? name : null;
  };

  const sign = (payload) => createHmac("sha256", key).update(payload).digest();
  const ticketFor = (name, expires) => {
    const payload = Buffer.from(JSON.stringify({ s: room, x: expires, n: name })).toString("base64url");
    return `${payload}.${sign(payload).toString("base64url")}`;
  };
  /**
   * Whether `ticket` admits to `session` now: signed here, for this room, unexpired, its holder still on the list.
   * Asked about a member already `present`, its age does not matter: the list decides whether they stay.
   */
  const admits = (session, ticket, present = false) => {
    if (session !== room || typeof ticket !== "string") return false;
    const [payload, signature, extra] = ticket.split(".");
    if (!payload || !signature || extra !== undefined) return false;
    const given = Buffer.from(signature, "base64url");
    const expected = sign(payload);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    let claims;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return false;
    }
    return claims.s === room && typeof claims.x === "number" && (present || claims.x > now()) && typeof claims.n === "string" && typeof allowed()[claims.n] === "string";
  };

  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra });
    res.end(body);
  };

  return (req, res) => {
    const path = new URL(req.url ?? "/", "http://host").pathname;

    // Asked by the rendezvous, not by a visitor: no sign-in, only the ticket.
    if (path === "/room-admit" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        let asked = {};
        try {
          asked = JSON.parse(body);
        } catch {
          asked = {};
        }
        res.writeHead(admits(asked.session, asked.credential, asked.present === true) ? 204 : 403, { "cache-control": "no-store" });
        res.end();
      });
      return;
    }

    const name = visitorOf(req);
    if (name === null) return send(res, 401, "text/plain", "sign in\n", { "www-authenticate": 'Basic realm="private world", charset="UTF-8"' });

    if (path === "/room-ticket" && req.method === "GET") {
      const expires = now() + TICKET_TTL_MS;
      return send(res, 200, "application/json", JSON.stringify({ ticket: ticketFor(name, expires), session: room, expires }));
    }
    if (path === "/world.veml") {
      return send(
        res,
        200,
        "model/vnd.veml+xml",
        `<?xml version="1.0" encoding="utf-8"?>
<veml xmlns="http://www.fivesqd.com/schemas/veml/4.0" version="4.0">
  <metadata>
    <title>A private world</title>
    <synchronization-service type="worldsync" address="${escapeAttr(rendezvous)}" id="main" session="${escapeAttr(room)}"/>
  </metadata>
</veml>
`,
      );
    }
    if (path === "/") {
      const boot = shell ? `<script type="module" src="${escapeAttr(shell)}"></script>` : "";
      return send(
        res,
        200,
        "text/html; charset=utf-8",
        `<!doctype html><html><head><meta charset="utf-8"><title>A private world</title>${boot}</head>
<body><veml-world src="/world.veml" room-ticket="/room-ticket"></veml-world></body></html>
`,
      );
    }
    send(res, 404, "text/plain", "not found\n");
  };
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(arg("port", "8080"));
  const allowedFile = resolve(arg("allowed", "allowed.json"));
  const rendezvous = arg("rendezvous", "");
  if (!rendezvous) {
    console.error("error: --rendezvous <ws(s) URL of a rendezvous started with --private-prefix private. --admit-url> is required");
    process.exit(2);
  }
  if (!existsSync(allowedFile)) {
    console.error(`error: ${allowedFile} not found; it holds who may enter, as {"name": "password"}`);
    process.exit(2);
  }
  // The signing key: made once, kept beside the list, never served.
  const keyFile = resolve(arg("key-file", "room-key"));
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  const handler = createPrivateRoomHost({ allowedFile, key: readFileSync(keyFile, "utf8").trim(), rendezvous, room: arg("room", "private.example"), shell: arg("shell", undefined) });
  createServer(handler).listen(port, arg("host", "127.0.0.1"), () => {
    console.log(`private-room host: http://${arg("host", "127.0.0.1")}:${port}/`);
    console.log(`  admission for the rendezvous: http://${arg("host", "127.0.0.1")}:${port}/room-admit`);
  });
}
