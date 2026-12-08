// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The instance host: a long-lived process, a plain WebSocket server, and
 * in-memory state.
 *
 * This file is the platform-aware side of the seam `src/host.ts` declares,
 * and it is deliberately OUTSIDE `src/`: the import ban scans `src/` for
 * sockets, timers and clocks, and this file exists to own all three. Its
 * whole job is `perform(effect)` — put a frame on a socket, put a frame on
 * every seated socket, arm a timer, keep an op — plus the three events a
 * transport produces: a connection, a message, a close.
 *
 * It imports no WebSocket library. The server is INJECTED as the smallest
 * structural shape a `ws` server has (`on("connection")`, and sockets with
 * `send`/`close`/`on`), which keeps the engine package's runtime dependency
 * list at zero, lets the test drive every
 * branch with a fake, and leaves `ws` to whoever runs a process — the bin
 * beside this file, or a shell's test harness.
 *
 * What is NOT here, stated: no attach-rate bucket (§7 puts it in the host,
 * keyed on a network identity; a public demo room has none worth keying —
 * the roster cap is the backstop), no TLS (terminated in front of the
 * process, per the binding), no StateStore (instance mode is in-memory by
 * definition; the endpoint host binds one).
 */

import { createAuthority, pureSyncRuntime, type Authority } from "../src/authority.js";
import { encodeFrame } from "../src/codec.js";
import type { Effect } from "../src/effects.js";
import type { VerifiedPrincipal } from "../src/host.js";
import type { RosterEntry } from "../src/roster.js";
import type { RuntimeSeam } from "../src/runtime.js";

/** What a socket must expose. `ws.WebSocket` satisfies it structurally. */
export interface SocketLike {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", handler: (data: unknown) => void): unknown;
  on(event: "close", handler: () => void): unknown;
}

/** What a server must expose. `ws.WebSocketServer` satisfies it structurally. */
export interface ServerLike {
  on(event: "connection", handler: (socket: SocketLike) => void): unknown;
}

/** The timer seam, so a test fires timers and a process uses the event loop. */
export interface TimerSource {
  set(fn: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

export interface InstanceHostOptions {
  readonly server: ServerLike;
  /** The session id every welcome names — §7's `session`, the room. */
  readonly session: string;
  /** The URL a joiner fetches its snapshot from (§6) — the world document's own address. */
  readonly snapshotFrom: string;
  /**
   * The credential verdict (§4). Default: a public room — any non-empty
   * credential verifies to one shared, NON-individuating principal, which
   * is what a world-document-named capability is. A deployment that can
   * tell its attachers apart supplies its own.
   */
  readonly verifyPrincipal?: (credential: unknown) => VerifiedPrincipal | null;
  /** A co-resident runtime, when there is one. Absent: pure sync. */
  readonly runtime?: RuntimeSeam;
  readonly now?: () => number;
  readonly nonce?: () => string;
  readonly timers?: TimerSource;
  /** Where the host says what it did. Default: nothing. */
  readonly log?: (line: string) => void;
  /** How many ordered ops to keep in memory for a late joiner. Bounded; oldest dropped. */
  readonly opWindow?: number;
  /**
   * How often each connection that can be pinged is, in ms; one that has not answered by the next ping is ended,
   * which is its member leaving. Default: DEFAULT_KEEPALIVE_MS. A room held in a tab, whose connections are data
   * channels with no ping, is never looked at: its members watch their own connections.
   */
  readonly keepaliveMs?: number;
  /** The interval seam for that check. Default: setInterval. */
  readonly intervals?: { set(fn: () => void, everyMs: number): unknown; clear(handle: unknown): void };
}

/**
 * How often a standing room pings its members' connections. A phone that loses its network, or whose browser is
 * closed, never closes its connection; without this its member would stay in the roster for ever, drawn where it
 * stood and counted against the room's cap. With it, a dead member is gone within two intervals.
 */
export const DEFAULT_KEEPALIVE_MS = 15_000;

export interface InstanceHost {
  /** Close every socket, cancel every timer. The process may then exit. */
  close(): void;
  roster(): readonly RosterEntry[];
  /** How many sockets are currently open, seated or not. */
  connections(): number;
  /** The retained ordered ops, oldest first. */
  ops(): readonly Record<string, unknown>[];
  /**
   * The host is going on purpose: tell every member who takes the room over (`authority/handoff`), before it goes.
   * `leaving` is the departing host's own connection, if it is in the room too, so it is not handed the room.
   * Returns the successor's member id, or null when there is nobody to hand to.
   */
  handOff(leaving?: SocketLike): number | null;
}

export const DEFAULT_OP_WINDOW = 1_024;

/** §4's public-capability verdict: every bearer is the same principal, and the room cannot tell them apart. */
export function publicRoom(credential: unknown): VerifiedPrincipal | null {
  return typeof credential === "string" && credential.length > 0 ? { principal: "public", individuates: false } : null;
}

/**
 * A room where one credential writes and everyone else listens: a world's
 * own service telling its changes, which no visitor may tell in its name.
 * The holder of `credential` is the principal `writer`; any other non-empty
 * credential is `public`, seated and told every op, but every op it submits
 * is refused FORBIDDEN by the grant. The credential is compared whole, in
 * time that does not depend on where it first differs.
 */
export function writerOnlyRoom(credential: string): Pick<InstanceHostOptions, "verifyPrincipal" | "runtime"> {
  if (credential.length < 16) throw new Error("a writer's credential is a secret of at least 16 characters");
  const same = (given: string): boolean => {
    let diff = given.length ^ credential.length;
    for (let i = 0; i < credential.length; i++) diff |= credential.charCodeAt(i) ^ (given.charCodeAt(i) || 0);
    return diff === 0;
  };
  return {
    verifyPrincipal: (given) => (typeof given === "string" && same(given) ? { principal: "writer", individuates: false } : publicRoom(given)),
    runtime: { ...pureSyncRuntime(), can: (principal) => principal === "writer" },
  };
}

const defaultTimers: TimerSource = {
  set: (fn, delayMs) => setTimeout(fn, delayMs),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** A `ws` message payload as text. Buffers and buffer lists are what `ws` hands over. */
function asText(data: unknown): string {
  // No Buffer: this host also runs in a browser tab, as the peer authority
  // behind a rendezvous. A Node Buffer is a Uint8Array, so it decodes the same way.
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data as Uint8Array);
  if (Array.isArray(data)) return data.map(asText).join("");
  return String(data);
}

export function createInstanceHost(options: InstanceHostOptions): InstanceHost {
  const now = options.now ?? (() => Date.now());
  const nonce = options.nonce ?? (() => globalThis.crypto.randomUUID());
  const timers = options.timers ?? defaultTimers;
  const log = options.log ?? (() => undefined);
  const verifyPrincipal = options.verifyPrincipal ?? publicRoom;
  const opWindow = options.opWindow ?? DEFAULT_OP_WINDOW;

  const authority: Authority = createAuthority({
    session: options.session,
    snapshotFrom: options.snapshotFrom,
    host: { capabilities: { now, nonce }, verifyPrincipal },
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
  });

  /** attachment id → socket. The id is the host's; the engine treats it as opaque. */
  const sockets = new Map<string, SocketLike>();
  const armed = new Map<string, unknown>();
  const ops: Record<string, unknown>[] = [];
  let next = 0;
  let closed = false;

  const deliverTo = (attachment: string, text: string): void => {
    const socket = sockets.get(attachment);
    if (socket === undefined) return;
    try {
      socket.send(text);
    } catch (err) {
      log(`send to ${attachment} failed: ${String(err)}`);
    }
  };

  const perform = (effects: readonly Effect[]): void => {
    for (const effect of effects) {
      switch (effect.kind) {
        case "send": {
          deliverTo(effect.to, encodeFrame(effect.frame));
          break;
        }
        case "publish": {
          // "authority → all" means every PARTICIPANT: a socket that is
          // open but never said hello is not in the room and hears nothing.
          const text = encodeFrame(effect.frame);
          for (const attachment of sockets.keys()) {
            if (authority.memberOf(attachment) !== undefined) deliverTo(attachment, text);
          }
          break;
        }
        case "setTimer": {
          const previous = armed.get(effect.name);
          if (previous !== undefined) timers.clear(previous);
          const delay = Math.max(0, effect.atMs - now());
          const handle = timers.set(() => {
            armed.delete(effect.name);
            if (!closed) perform(authority.timer(effect.name));
          }, delay);
          armed.set(effect.name, handle);
          break;
        }
        case "storeOp": {
          ops.push(effect.record);
          if (ops.length > opWindow) ops.splice(0, ops.length - opWindow);
          break;
        }
      }
    }
  };

  // The dead-connection check (DEFAULT_KEEPALIVE_MS): armed with the first connection that can be pinged.
  type Pingable = SocketLike & { ping(): void; terminate(): void; on(event: "pong", handler: () => void): unknown };
  const pingable = (socket: SocketLike): socket is Pingable =>
    typeof (socket as Partial<Pingable>).ping === "function" && typeof (socket as Partial<Pingable>).terminate === "function";
  const intervals = options.intervals ?? {
    set: (fn: () => void, everyMs: number): unknown => setInterval(fn, everyMs),
    clear: (handle: unknown): void => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  /** attachment → it was pinged and has not answered since */
  const unanswered = new Map<string, boolean>();
  let keepalive: unknown;
  const watch = (attachment: string, socket: SocketLike): void => {
    if (!pingable(socket)) return;
    unanswered.set(attachment, false);
    socket.on("pong", () => {
      if (unanswered.has(attachment)) unanswered.set(attachment, false);
    });
    keepalive ??= intervals.set(() => {
      for (const [id, waiting] of [...unanswered]) {
        const s = sockets.get(id);
        if (s === undefined || !pingable(s)) {
          unanswered.delete(id);
          continue;
        }
        try {
          if (waiting) {
            log(`${id} answered no ping; its connection is ended`);
            s.terminate();
            // A socket that does not say it closed is let go all the same.
            if (sockets.delete(id)) perform(authority.detach(id));
            unanswered.delete(id);
            continue;
          }
          unanswered.set(id, true);
          s.ping();
        } catch {
          /* a socket mid-close; its close event detaches it */
        }
      }
    }, options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS);
  };

  options.server.on("connection", (socket) => {
    if (closed) {
      socket.close(1001, "closing");
      return;
    }
    const attachment = `a${(next += 1)}`;
    sockets.set(attachment, socket);
    log(`${attachment} connected`);
    watch(attachment, socket);

    socket.on("message", (data) => {
      if (!sockets.has(attachment)) return;
      perform(authority.deliver(attachment, asText(data)));
    });

    socket.on("close", () => {
      if (!sockets.delete(attachment)) return;
      log(`${attachment} closed`);
      // The transport's liveness verdict (§3.3) — the only kind there is
      // on this binding, and never inferred from silence.
      perform(authority.detach(attachment));
    });
  });

  // The engine's own timers, armed once. From here on it re-arms itself.
  perform(authority.start());

  return {
    close() {
      if (closed) return;
      closed = true;
      for (const handle of armed.values()) timers.clear(handle);
      armed.clear();
      if (keepalive !== undefined) intervals.clear(keepalive);
      unanswered.clear();
      for (const [attachment, socket] of sockets) {
        sockets.delete(attachment);
        try {
          socket.close(1001, "authority closing");
        } catch {
          /* already gone */
        }
      }
    },
    roster: () => authority.roster(),
    connections: () => sockets.size,
    ops: () => ops.slice(),
    handOff(leaving) {
      if (closed) return null;
      const own = leaving === undefined ? undefined : [...sockets].find(([, s]) => s === leaving)?.[0];
      const { to, effects } = authority.handOff(own === undefined ? undefined : authority.memberOf(own));
      perform(effects);
      if (to !== null) log(`handing the room to member ${to}`);
      return to;
    },
  };
}
