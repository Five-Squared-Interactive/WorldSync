// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The rendezvous (protocol §4.2.1): the party a world can name
 * as its sync address so peer-authority mode can be joined by opening a link.
 *
 * It introduces a joiner to the session's authority and does nothing else.
 * It is never the authority, so it runs no engine: it orders nothing, leases
 * nothing, holds no snapshot. What it keeps is which attachments are present
 * in which session, for as long as they are present (C4), and that is small
 * and stateless enough to run anywhere, including as a serverless function
 * over a table.
 *
 * Like the instance host, the server is INJECTED as the smallest structural
 * shape a `ws` server has, so this file imports no WebSocket library and a
 * test reaches every branch without a port.
 */

import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type MessageType } from "../src/codec.js";
import type { ServerLike, SocketLike } from "./instance.js";
import type { RelayProvider } from "./relay.js";
export type { RelayProvider, RelayIceServer } from "./relay.js";

/** An interval source, so a test fires it and a process uses the event loop. */
export interface IntervalSource {
  set(fn: () => void, everyMs: number): unknown;
  clear(handle: unknown): void;
}

/**
 * How often every attachment is pinged. Proxies cut idle WebSockets (behind
 * CloudFront, at 600 s); the rendezvous then forgets the holder, and the next
 * visitor opens a second room. A ping well inside that limit keeps the
 * connection counted as active.
 *
 * The ping is also how a dead connection is found. A phone whose browser was
 * closed, or that lost its network, never says it is gone, and a holder that
 * is never let go keeps its room from everyone who comes after. So an
 * attachment that has not answered one ping by the time of the next is ended,
 * which is its leaving: a dead holder frees its room within two intervals.
 */
export const DEFAULT_KEEPALIVE_MS = 15_000;

/**
 * How long a holder has to answer an offer the rendezvous passed to it. A
 * page that is suspended (a phone's tab in the background) keeps its
 * connection, and its browser answers pings for it, but its script answers
 * nothing; a page that is running answers an offer in well under a second.
 */
export const DEFAULT_ANSWER_TIMEOUT_MS = 5_000;
/** How often the rendezvous looks for an offer left unanswered. */
export const DEFAULT_ANSWER_CHECK_MS = 1_000;

const defaultIntervals: IntervalSource = {
  set: (fn, everyMs) => setInterval(fn, everyMs),
  clear: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export interface RendezvousOptions {
  readonly server: ServerLike;
  /** Default: DEFAULT_KEEPALIVE_MS. */
  readonly keepaliveMs?: number;
  readonly timers?: IntervalSource;
  /** Unique, not secret: a handle names an attachment at this rendezvous only. */
  readonly nonce?: () => string;
  readonly log?: (line: string) => void;
  /**
   * The relay behind this rendezvous (protocol §4.2.1, *Reaching each
   * other*): short-lived ICE servers handed to every attacher with its hold
   * or join, so two visitors no direct path reaches still meet. Absent, the
   * answers carry no `ice_servers` and are exactly what they were.
   */
  readonly relay?: RelayProvider;
  /**
   * Whether an attacher may be introduced to a session, from the hello's credential (protocol §4.2.1, *Admit*): a
   * deployment that keeps some sessions private answers false for anyone they are not for. Refused, or failing, the
   * attacher is denied `UNAUTHENTICATED` and closed, holding and joining nothing. Absent, every attacher is
   * introduced, as before. `present` is true when the attacher is already in the session and is being asked about
   * again (*Staying admitted*), so the deployment may judge a credential that has aged since it attached.
   */
  readonly admit?: (session: string, credential: unknown, present?: boolean) => boolean | Promise<boolean>;
  /**
   * Which sessions are private (protocol §4.2.1, *Staying admitted*). In one, each member stays attached, is asked
   * about again every `readmitMs`, and the authority is told with `rendezvous/leave` when a member's attachment
   * closes (or every member, when the authority's does). Absent, no session is, and admission is at attach only.
   */
  readonly isPrivate?: (session: string) => boolean;
  /** How often a private session's members are asked about again. Default: DEFAULT_READMIT_MS. */
  readonly readmitMs?: number;
  /** How long a holder has to answer an offer passed to it. Default: DEFAULT_ANSWER_TIMEOUT_MS. */
  readonly answerTimeoutMs?: number;
  /** How often unanswered offers are looked for. Default: DEFAULT_ANSWER_CHECK_MS. */
  readonly answerCheckMs?: number;
  /** The clock unanswered offers are timed on. Default: Date.now. */
  readonly now?: () => number;
}

/** How often a private session's members are asked about again: also the most a removed member stays. */
export const DEFAULT_READMIT_MS = 60_000;

export interface Rendezvous {
  /** How many attachments are open, and how many sessions have one. */
  stats(): { attachments: number; sessions: number };
  close(): void;
}

const SIGNALS: ReadonlySet<string> = new Set(["signal/offer", "signal/answer", "signal/candidate"]);

interface Attachment {
  readonly socket: SocketLike;
  readonly handle: string;
  session: string | null;
  /** For a joiner: the authority it was told to join. The only party it may signal. */
  authority: string | null;
  /** A hello is being admitted: a second one is ignored, as after a session is settled. */
  admitting?: boolean;
  /** In a private session: the credential it attached with, asked about again while it stays. */
  credential?: unknown;
  /** In a private session (`isPrivate`): it stays, is asked about again, and its leaving is told. */
  private?: boolean;
  /** A re-check is under way: the next interval does not ask again until it answers. */
  rechecking?: boolean;
  /** It was pinged and has not answered since. */
  unanswered?: boolean;
  /** For a joiner: when its first offer was passed to its authority, until that authority answers it. */
  offeredAt?: number | null;
}

/** A `ws` payload as text, without assuming Node's Buffer exists. */
function asText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data as Uint8Array);
  if (Array.isArray(data)) return data.map(asText).join("");
  return String(data);
}

export function createRendezvous(options: RendezvousOptions): Rendezvous {
  const nonce = options.nonce ?? (() => globalThis.crypto.randomUUID());
  const log = options.log ?? (() => undefined);
  const intervals = options.timers ?? defaultIntervals;
  const now = options.now ?? (() => Date.now());
  const answerTimeoutMs = options.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS;

  /** handle → attachment */
  const attachments = new Map<string, Attachment>();
  /** session → the handle holding it */
  const holders = new Map<string, string>();
  /** session → how many attachments name it, so an empty session is forgotten */
  const counts = new Map<string, number>();

  const send = (to: Attachment, type: MessageType, body: Record<string, unknown>): void => {
    try {
      to.socket.send(encodeFrame({ v: PROTOCOL_VERSION, type, body }));
    } catch (err) {
      log(`send to ${to.handle} failed: ${String(err)}`);
    }
  };

  /**
   * The relay's servers for one answer, or nothing: a provider that fails,
   * times out or answers nothing leaves the field off, and the hand-off is
   * the same as without a relay.
   */
  const relayServers = async (): Promise<Record<string, unknown>> => {
    if (!options.relay) return {};
    try {
      const servers = await options.relay.iceServers();
      return servers && servers.length > 0 ? { ice_servers: servers } : {};
    } catch (err) {
      log(`relay: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  };

  const onHello = (a: Attachment, body: Record<string, unknown>): void => {
    if (a.session !== null || a.admitting) return; // one hello per attachment
    const session = body["session"];
    if (typeof session !== "string" || session.length === 0) {
      a.socket.close(1008, "a hello to a rendezvous names its session");
      return;
    }
    if (!options.admit) return seat(a, session);
    // Admitted first: until the deployment says yes, the attacher holds nothing and joins nothing. A check that
    // fails is a no, never a yes.
    a.admitting = true;
    const admit = options.admit;
    void Promise.resolve()
      .then(() => admit(session, body["credential"]))
      .then(
        (ok) => ok === true,
        () => false,
      )
      .then((ok) => {
        if (attachments.get(a.handle) !== a) return; // gone while it was being admitted
        a.admitting = false;
        if (ok) {
          if (options.isPrivate?.(session)) {
            a.private = true;
            a.credential = body["credential"];
          }
          return seat(a, session);
        }
        log(`${a.handle} not admitted to ${session}`);
        send(a, "session/deny", { code: "UNAUTHENTICATED" });
        a.socket.close(1008, "not admitted to this session");
      });
  };

  /** Seats an attacher in its session: it holds when nobody does, else it joins the holder. */
  const seat = (a: Attachment, session: string): void => {
    a.session = session;
    counts.set(session, (counts.get(session) ?? 0) + 1);
    // Who holds is settled HERE, in arrival order, before any wait on the
    // relay: two attachers arriving together must not both be told to hold.
    const holder = holders.get(session);
    const answer: [MessageType, Record<string, unknown>] =
      holder === undefined ? ["rendezvous/hold", { you: a.handle }] : ["rendezvous/join", { you: a.handle, authority: holder }];
    if (holder === undefined) {
      holders.set(session, a.handle);
      log(`${a.handle} holds ${session}`);
    } else {
      a.authority = holder;
      log(`${a.handle} joins ${session} (authority ${holder})`);
    }
    // Without a relay the answer goes now, on this turn, as it always did.
    if (!options.relay) {
      send(a, answer[0], answer[1]);
      return;
    }
    void relayServers().then((extra) => {
      if (attachments.get(a.handle) !== a) return; // gone while the relay answered
      send(a, answer[0], { ...answer[1], ...extra });
    });
  };

  /** Relay only between a joiner and its own authority, in either direction. */
  const onSignal = (from: Attachment, type: MessageType, body: Record<string, unknown>): void => {
    const to = attachments.get(String(body["to"]));
    if (to === undefined || from.session === null || to.session !== from.session) return;
    const joinerToAuthority = from.authority === to.handle;
    const authorityToJoiner = to.authority === from.handle && holders.get(from.session) === from.handle;
    if (!joinerToAuthority && !authorityToJoiner) return;
    // A joiner's first offer starts the holder's time to answer; any answer from the holder to it ends it for good.
    if (joinerToAuthority && type === "signal/offer" && from.offeredAt === undefined) from.offeredAt = now();
    if (authorityToJoiner && type === "signal/answer") to.offeredAt = null;
    send(to, type, { ...body, from: from.handle });
  };

  /**
   * A holder that was passed an offer and has not answered it in time is not running: it is let go, and so is
   * every joiner waiting on it, so they attach again at once and the first of them holds (§4.2.1, Departure).
   */
  const letGoOfSilentHolders = (): void => {
    const at = now();
    const silent = new Set<string>();
    for (const a of attachments.values()) {
      if (typeof a.offeredAt !== "number" || a.authority === null || a.session === null) continue;
      if (at - a.offeredAt < answerTimeoutMs) continue;
      if (holders.get(a.session) === a.authority) silent.add(a.authority);
      else a.offeredAt = null; // its authority already left; its own close or re-attach settles it
    }
    for (const handle of silent) {
      const holder = attachments.get(handle);
      if (holder === undefined) continue;
      log(`${handle} did not answer an offer in ${answerTimeoutMs} ms; ${holder.session} is let go`);
      const waiting = [...attachments.values()].filter((a) => a.authority === handle);
      end(holder, 4001, "the holder did not answer an offer");
      for (const a of waiting) end(a, 1012, "the room's holder is gone; attach again");
    }
  };
  const end = (a: Attachment, code: number, reason: string): void => {
    try {
      a.socket.close(code, reason);
    } catch {
      /* already gone */
    }
    // A socket that does not say it closed is forgotten all the same.
    detach(a);
  };

  const detach = (a: Attachment): void => {
    if (!attachments.delete(a.handle)) return;
    if (a.session === null) return;
    const left = (counts.get(a.session) ?? 1) - 1;
    if (left <= 0) counts.delete(a.session);
    else counts.set(a.session, left);
    const wasHolder = holders.get(a.session) === a.handle;
    if (wasHolder) {
      holders.delete(a.session);
      log(`${a.handle} left; ${a.session} has no authority`);
    }
    if (!a.private) return;
    // In a private session a member's attachment is its place in the session (§4.2.1, Staying admitted): its
    // authority is told it left, or, when it was the authority, every member still here is.
    const session = a.session;
    if (wasHolder) {
      for (const other of attachments.values()) {
        if (other.session === session) send(other, "rendezvous/leave", { member: a.handle });
      }
      return;
    }
    const holder = a.authority !== null ? attachments.get(a.authority) : undefined;
    if (holder && holders.get(session) === holder.handle) send(holder, "rendezvous/leave", { member: a.handle });
  };

  /** Asks again about every member of a private session; one no longer accepted is denied and closed. */
  const recheck = (): void => {
    const admit = options.admit;
    if (!admit) return;
    for (const a of attachments.values()) {
      if (!a.private || a.session === null || a.rechecking) continue;
      a.rechecking = true;
      const session = a.session;
      void Promise.resolve()
        .then(() => admit(session, a.credential, true))
        .then(
          (ok) => ok === true,
          () => false,
        )
        .then((ok) => {
          a.rechecking = false;
          if (ok || attachments.get(a.handle) !== a) return;
          log(`${a.handle} no longer admitted to ${session}`);
          send(a, "session/deny", { code: "UNAUTHENTICATED" });
          a.socket.close(1008, "no longer admitted to this session");
        });
    }
  };
  const readmit = options.isPrivate && options.admit ? intervals.set(recheck, options.readmitMs ?? DEFAULT_READMIT_MS) : undefined;

  // A WebSocket ping on every attachment: `ws` sockets expose `ping()`, and
  // browsers answer it themselves. A socket shape without one is left alone.
  // One that has not answered the ping before is a dead connection, and is ended (a socket that can be: `ws`
  // sockets expose `terminate()` and say `pong`).
  const keepalive = intervals.set(() => {
    for (const a of [...attachments.values()]) {
      const socket = a.socket as SocketLike & { ping?: () => void; terminate?: () => void };
      try {
        if (a.unanswered && typeof socket.terminate === "function") {
          log(`${a.handle} answered no ping; its connection is ended`);
          socket.terminate();
          detach(a);
          continue;
        }
        if (typeof socket.ping !== "function") continue;
        a.unanswered = true;
        socket.ping();
      } catch {
        /* a socket mid-close; its close event detaches it */
      }
    }
  }, options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS);
  const answerCheck = intervals.set(letGoOfSilentHolders, options.answerCheckMs ?? DEFAULT_ANSWER_CHECK_MS);

  options.server.on("connection", (socket) => {
    const a: Attachment = { socket, handle: nonce(), session: null, authority: null };
    attachments.set(a.handle, a);
    socket.on("message", (data) => {
      if (!attachments.has(a.handle)) return;
      const decoded = decodeFrame(asText(data));
      if (!decoded.ok) return;
      const { type, body } = decoded.envelope;
      if (type === "session/hello") onHello(a, body);
      else if (SIGNALS.has(type)) onSignal(a, type, body);
      // Anything else is not the rendezvous's business (§4.2.1: it relays
      // the signal family and nothing else).
    });
    socket.on("close", () => detach(a));
    (socket as unknown as { on(event: "pong", handler: () => void): unknown }).on("pong", () => {
      a.unanswered = false;
    });
  });

  return {
    stats: () => ({ attachments: attachments.size, sessions: counts.size }),
    close() {
      intervals.clear(keepalive);
      intervals.clear(answerCheck);
      if (readmit !== undefined) intervals.clear(readmit);
      for (const a of [...attachments.values()]) {
        try {
          a.socket.close(1001, "rendezvous closing");
        } catch {
          /* already gone */
        }
        detach(a);
      }
    },
  };
}
