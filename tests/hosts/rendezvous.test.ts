// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The rendezvous (protocol §4.2.1): a party that
 * introduces a joiner to a peer authority and does nothing else.
 *
 * Two tiers, as for the instance host: a structural fake that reaches every
 * branch without a port, and a real `ws` server with real sockets, so a
 * rendezvous that only works against its own fake cannot pass.
 */
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type Envelope, type MessageType } from "../../src/codec.js";
import type { ServerLike, SocketLike } from "../../hosts/instance.js";
import { createRendezvous, type Rendezvous } from "../../hosts/rendezvous.js";

type Handler = (...args: unknown[]) => void;

class FakeSocket implements SocketLike {
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private readonly handlers = new Map<string, Handler[]>();
  on(event: string, handler: Handler): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  send(text: string): void {
    this.sent.push(text);
  }
  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    this.emit("close");
  }
  receive(text: string): void {
    this.emit("message", text);
  }
  drop(): void {
    this.closed = { code: 1006 };
    this.emit("close");
  }
  private emit(event: string, ...args: unknown[]): void {
    for (const h of this.handlers.get(event) ?? []) h(...args);
  }
  frames(): Envelope[] {
    return this.sent.map((t) => {
      const d = decodeFrame(t);
      if (!d.ok) throw new Error(`undecodable frame: ${t}`);
      return d.envelope;
    });
  }
  last(): Envelope | undefined {
    return this.frames().at(-1);
  }
}

class FakeServer implements ServerLike {
  private handler: ((s: SocketLike) => void) | null = null;
  on(_event: "connection", handler: (socket: SocketLike) => void): void {
    this.handler = handler;
  }
  connect(): FakeSocket {
    const s = new FakeSocket();
    this.handler?.(s);
    return s;
  }
}

const frame = (type: MessageType, body: Record<string, unknown>): string =>
  encodeFrame({ v: PROTOCOL_VERSION, type, body });
const hello = (session: string): string => frame("session/hello", { credential: "public", session });

function setup(): { server: FakeServer; rv: Rendezvous } {
  const server = new FakeServer();
  let n = 0;
  const rv = createRendezvous({ server, nonce: () => `h${(n += 1)}` });
  return { server, rv };
}

/** Attach one socket to `session` and return it with the handle it was given. */
function attach(server: FakeServer, session: string): { s: FakeSocket; reply: Envelope } {
  const s = server.connect();
  s.receive(hello(session));
  const reply = s.last();
  if (!reply) throw new Error("no reply to hello");
  return { s, reply };
}

describe("attach: the first holds, the rest join it (#404 test 2)", () => {
  it("answers the first attacher hold, and later ones join naming the holder", () => {
    const { server } = setup();
    const a = attach(server, "room");
    expect(a.reply.type).toBe("rendezvous/hold");
    const you = a.reply.body["you"];
    expect(typeof you).toBe("string");

    const b = attach(server, "room");
    expect(b.reply.type).toBe("rendezvous/join");
    expect(b.reply.body["authority"]).toBe(you);
    const c = attach(server, "room");
    expect(c.reply.type).toBe("rendezvous/join");
    expect(c.reply.body["authority"]).toBe(you);
  });

  it("keeps sessions apart: another session's first attacher holds its own", () => {
    const { server } = setup();
    attach(server, "room");
    expect(attach(server, "other").reply.type).toBe("rendezvous/hold");
  });

  it("settles a race by arrival order: of two hellos, the first holds", () => {
    const { server } = setup();
    const x = server.connect();
    const y = server.connect();
    y.receive(hello("room"));
    x.receive(hello("room"));
    expect(y.last()?.type).toBe("rendezvous/hold");
    expect(x.last()?.type).toBe("rendezvous/join");
  });

  it("refuses a hello that names no session, and answers nothing", () => {
    const { server } = setup();
    const s = server.connect();
    s.receive(frame("session/hello", { credential: "public" }));
    expect(s.sent).toEqual([]);
    expect(s.closed?.code).toBe(1008);
  });

  it("ignores a second hello on the same attachment", () => {
    const { server } = setup();
    const a = attach(server, "room");
    a.s.receive(hello("elsewhere"));
    expect(a.s.sent.length).toBe(1);
    expect(attach(server, "elsewhere").reply.type).toBe("rendezvous/hold");
  });
});

// A deployment may keep some sessions private: the rendezvous then introduces an attacher only when its credential
// is admitted for that session, and answers anyone else with a deny, holding nothing for them.
describe("admit: a private session is introduced only to an admitted credential", () => {
  const helloWith = (session: string, credential: string): string => frame("session/hello", { credential, session });
  const admitting = () => {
    const server = new FakeServer();
    let n = 0;
    const asked: Array<{ session: string; credential: unknown }> = [];
    const rv = createRendezvous({
      server,
      nonce: () => `h${(n += 1)}`,
      admit: async (session, credential) => {
        asked.push({ session, credential });
        return credential === `ticket-for-${session}`;
      },
    });
    return { server, rv, asked };
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("an admitted credential holds or joins as before", async () => {
    const { server, asked } = admitting();
    const a = server.connect();
    a.receive(helloWith("private.w1", "ticket-for-private.w1"));
    await settle();
    expect(a.last()?.type).toBe("rendezvous/hold");
    const b = server.connect();
    b.receive(helloWith("private.w1", "ticket-for-private.w1"));
    await settle();
    expect(b.last()?.type).toBe("rendezvous/join");
    expect(asked).toEqual([
      { session: "private.w1", credential: "ticket-for-private.w1" },
      { session: "private.w1", credential: "ticket-for-private.w1" },
    ]);
  });

  it("anyone else is denied UNAUTHENTICATED and closed, and never becomes the holder", async () => {
    const { server } = admitting();
    const stranger = server.connect();
    stranger.receive(helloWith("private.w1", "public"));
    await settle();
    expect(stranger.last()).toMatchObject({ type: "session/deny", body: { code: "UNAUTHENTICATED" } });
    expect(stranger.closed).not.toBeNull();
    // The room is still unheld: the next admitted attacher holds it, never joins a stranger.
    const owner = server.connect();
    owner.receive(helloWith("private.w1", "ticket-for-private.w1"));
    await settle();
    expect(owner.last()?.type).toBe("rendezvous/hold");
    // A ticket for another room is no ticket for this one.
    const elsewhere = server.connect();
    elsewhere.receive(helloWith("private.w1", "ticket-for-private.w2"));
    await settle();
    expect(elsewhere.last()?.type).toBe("session/deny");
  });

  it("two admitted attachers arriving together: still exactly one holds", async () => {
    const { server } = admitting();
    const x = server.connect();
    const y = server.connect();
    x.receive(helloWith("private.w1", "ticket-for-private.w1"));
    y.receive(helloWith("private.w1", "ticket-for-private.w1"));
    await settle();
    expect([x.last()?.type, y.last()?.type].sort()).toEqual(["rendezvous/hold", "rendezvous/join"]);
  });

  it("an admission check that throws refuses, never admits", async () => {
    const server = new FakeServer();
    createRendezvous({ server, admit: async () => { throw new Error("the host is down"); } });
    const s = server.connect();
    s.receive(helloWith("private.w1", "ticket-for-private.w1"));
    await settle();
    expect(s.last()?.type).toBe("session/deny");
  });
});

describe("staying admitted: a private session asks again, and tells the authority who left (#897)", () => {
  const helloWith = (session: string, credential: string): string => frame("session/hello", { credential, session });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** A rendezvous whose judge admits `ticket-<name>` while `allowed` holds the name; the interval fires by hand. */
  const staying = () => {
    const server = new FakeServer();
    const armed: Array<{ fn: () => void; ms: number }> = [];
    const allowed = new Set(["owner", "friend", "guest"]);
    const asked: Array<{ credential: unknown; present: boolean | undefined }> = [];
    const rechecked: string[] = [];
    let n = 0;
    const rv = createRendezvous({
      server,
      nonce: () => `h${(n += 1)}`,
      timers: { set: (fn, ms) => (armed.push({ fn, ms }), armed.length - 1), clear: () => undefined },
      isPrivate: (session) => session.startsWith("private."),
      readmitMs: 60_000,
      admit: async (session, credential, present) => {
        if (present) rechecked.push(session);
        if (!session.startsWith("private.")) return true;
        asked.push({ credential, present });
        return typeof credential === "string" && allowed.has(credential.replace(/^ticket-/, ""));
      },
    });
    const recheck = async () => {
      for (const t of armed.filter((x) => x.ms === 60_000)) t.fn();
      await settle();
      await settle();
    };
    const join = async (session: string, who: string) => {
      const s = server.connect();
      s.receive(helloWith(session, `ticket-${who}`));
      await settle();
      return s;
    };
    return { server, rv, allowed, asked, rechecked, recheck, join, armed };
  };

  it("asks again about every member of a private session at the interval, saying they are present", async () => {
    const { join, recheck, asked, armed } = staying();
    await join("private.w1", "owner");
    await join("private.w1", "friend");
    expect(armed.some((t) => t.ms === 60_000)).toBe(true);
    asked.length = 0;
    await recheck();
    expect(asked).toEqual([
      { credential: "ticket-owner", present: true },
      { credential: "ticket-friend", present: true },
    ]);
  });

  it("a member no longer accepted is denied and closed, and the authority is told it left", async () => {
    const { join, recheck, allowed } = staying();
    const owner = await join("private.w1", "owner");
    const friend = await join("private.w1", "friend");
    expect(friend.last()).toMatchObject({ type: "rendezvous/join", body: { you: "h2", authority: "h1" } });
    allowed.delete("friend");
    await recheck();
    expect(friend.last()).toMatchObject({ type: "session/deny", body: { code: "UNAUTHENTICATED" } });
    expect(friend.closed).not.toBeNull();
    expect(owner.last()).toMatchObject({ type: "rendezvous/leave", body: { member: "h2" } });
    expect(owner.closed).toBeNull();
  });

  it("a joiner that closes its attachment in a private session leaves it: the authority is told", async () => {
    const { join } = staying();
    const owner = await join("private.w1", "owner");
    const friend = await join("private.w1", "friend");
    friend.drop();
    expect(owner.last()).toMatchObject({ type: "rendezvous/leave", body: { member: "h2" } });
  });

  it("when the authority itself is refused, every other member is told their authority left, and the next attacher holds", async () => {
    const { join, recheck, allowed } = staying();
    const owner = await join("private.w1", "owner");
    const friend = await join("private.w1", "friend");
    const guest = await join("private.w1", "guest");
    allowed.delete("owner");
    await recheck();
    expect(owner.last()?.type).toBe("session/deny");
    expect(friend.last()).toMatchObject({ type: "rendezvous/leave", body: { member: "h1" } });
    expect(guest.last()).toMatchObject({ type: "rendezvous/leave", body: { member: "h1" } });
    const back = await join("private.w1", "friend");
    expect(back.last()?.type).toBe("rendezvous/hold");
  });

  it("a session that is not private is asked nothing again and tells nobody of a leave", async () => {
    const { join, recheck, rechecked } = staying();
    await join("private.w1", "owner");
    const a = await join("open-room", "owner");
    const b = await join("open-room", "nobody-listed");
    expect(b.last()?.type).toBe("rendezvous/join");
    await recheck();
    expect(rechecked).toEqual(["private.w1"]);
    b.drop();
    expect(a.last()?.type).toBe("rendezvous/hold");
  });

  it("without isPrivate, nothing changes: no re-check is armed", () => {
    const server = new FakeServer();
    const armed: number[] = [];
    createRendezvous({ server, timers: { set: (_fn, ms) => armed.push(ms), clear: () => undefined }, admit: async () => true });
    // The keepalive and the look for unanswered offers, and no re-check (which would be at DEFAULT_READMIT_MS).
    expect(armed).toEqual([15_000, 1_000]);
  });
});

describe("relay: only the signal family, only between a joiner and its authority (#404 test 2)", () => {
  function pair() {
    const { server, rv } = setup();
    const a = attach(server, "room");
    const b = attach(server, "room");
    const c = attach(server, "room");
    const A = a.reply.body["you"] as string;
    const B = b.reply.body["you"] as string;
    const C = c.reply.body["you"] as string;
    return { server, rv, a: a.s, b: b.s, c: c.s, A, B, C };
  }

  it("relays offer and candidate from a joiner to its authority, stamped with who sent it", () => {
    const { a, b, A, B } = pair();
    const before = a.sent.length;
    b.receive(frame("signal/offer", { to: A, sdp: "v=0 offer" }));
    b.receive(frame("signal/candidate", { to: A, candidate: "cand-b" }));
    const got = a.frames().slice(before);
    expect(got.map((f) => f.type)).toEqual(["signal/offer", "signal/candidate"]);
    expect(got[0]?.body).toMatchObject({ from: B, sdp: "v=0 offer" });
    expect(got[1]?.body).toMatchObject({ from: B, candidate: "cand-b" });
  });

  it("relays answer and candidate from the authority back to that joiner", () => {
    const { a, b, A, B } = pair();
    b.receive(frame("signal/offer", { to: A, sdp: "v=0 offer" }));
    const before = b.sent.length;
    a.receive(frame("signal/answer", { to: B, sdp: "v=0 answer" }));
    a.receive(frame("signal/candidate", { to: B, candidate: "cand-a" }));
    const got = b.frames().slice(before);
    expect(got.map((f) => f.type)).toEqual(["signal/answer", "signal/candidate"]);
    expect(got[0]?.body).toMatchObject({ from: A, sdp: "v=0 answer" });
  });

  it("never broadcasts: a third attacher hears nothing of the pair's exchange", () => {
    const { a, b, c, A, B } = pair();
    const before = c.sent.length;
    b.receive(frame("signal/offer", { to: A, sdp: "x" }));
    a.receive(frame("signal/answer", { to: B, sdp: "y" }));
    expect(c.sent.length).toBe(before);
  });

  it("does not relay between two joiners, nor to a handle in another session", () => {
    const { server, b, c, B, C } = pair();
    const other = attach(server, "other");
    const O = other.reply.body["you"] as string;
    const beforeC = c.sent.length;
    const beforeO = other.s.sent.length;
    b.receive(frame("signal/offer", { to: C, sdp: "x" }));
    b.receive(frame("signal/offer", { to: O, sdp: "x" }));
    expect(c.sent.length).toBe(beforeC);
    expect(other.s.sent.length).toBe(beforeO);
    // …and the authority of `other` cannot reach into `room` either.
    const beforeB = b.sent.length;
    other.s.receive(frame("signal/answer", { to: B, sdp: "x" }));
    expect(b.sent.length).toBe(beforeB);
  });

  it("relays nothing but the signal family", () => {
    const { a, b, A } = pair();
    const before = a.sent.length;
    for (const type of ["presence/chat", "op/submit", "state/transform", "session/bye"] as const) {
      b.receive(frame(type, { to: A, text: "hi" }));
    }
    expect(a.sent.length).toBe(before);
  });
});

describe("departure and retention (#404 test 3)", () => {
  it("forgets a departed authority: the next attacher holds", () => {
    const { server } = setup();
    const a = attach(server, "room");
    attach(server, "room");
    a.s.drop();
    expect(attach(server, "room").reply.type).toBe("rendezvous/hold");
  });

  it("a joiner leaving does not disturb the authority", () => {
    const { server } = setup();
    const a = attach(server, "room");
    const b = attach(server, "room");
    b.s.drop();
    const again = attach(server, "room");
    expect(again.reply.type).toBe("rendezvous/join");
    expect(again.reply.body["authority"]).toBe(a.reply.body["you"]);
  });

  it("retains nothing once every attachment has gone", () => {
    const { server, rv } = setup();
    const a = attach(server, "room");
    const b = attach(server, "room");
    expect(rv.stats()).toEqual({ attachments: 2, sessions: 1 });
    a.s.drop();
    b.s.drop();
    expect(rv.stats()).toEqual({ attachments: 0, sessions: 0 });
  });
});

describe("over a real WebSocket server", () => {
  let wss: WebSocketServer | null = null;
  const open: WebSocket[] = [];
  const closers: Array<() => void> = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) c();
    for (const s of open.splice(0)) s.close();
    await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
    wss = null;
  });

  function next(ws: WebSocket): Promise<Envelope> {
    return new Promise((resolve, reject) => {
      ws.once("message", (data) => {
        const d = decodeFrame(String(data));
        if (d.ok) resolve(d.envelope);
        else reject(new Error(d.code));
      });
    });
  }

  it("holds, joins and relays an offer between two real sockets", async () => {
    wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const rv = createRendezvous({ server: wss as unknown as ServerLike });
    closers.push(() => rv.close());
    await new Promise<void>((r) => wss!.once("listening", () => r()));
    const { port } = wss.address() as { port: number };
    const url = `ws://127.0.0.1:${port}`;
    const connect = async (): Promise<WebSocket> => {
      const ws = new WebSocket(url);
      open.push(ws);
      await new Promise<void>((r) => ws.once("open", () => r()));
      return ws;
    };

    const a = await connect();
    const aReply = next(a);
    a.send(hello("room"));
    const held = await aReply;
    expect(held.type).toBe("rendezvous/hold");

    const b = await connect();
    const bReply = next(b);
    b.send(hello("room"));
    const joined = await bReply;
    expect(joined.type).toBe("rendezvous/join");
    expect(joined.body["authority"]).toBe(held.body["you"]);

    const relayed = next(a);
    b.send(frame("signal/offer", { to: held.body["you"], sdp: "v=0 real" }));
    const got = await relayed;
    expect(got.type).toBe("signal/offer");
    expect(got.body).toMatchObject({ from: joined.body["you"], sdp: "v=0 real" });
  });
});

// Behind a CDN or proxy, an idle connection is cut at the proxy's idle limit
// (600 s on CloudFront). The rendezvous would then forget the holder, and the
// next visitor would open a SECOND room. So it keeps every attachment alive:
// a WebSocket ping on each, on an interval well inside any proxy's idle limit.
describe("keepalive (#404, measured live)", () => {
  class PingSocket extends FakeSocket {
    pings = 0;
    ping(): void {
      this.pings += 1;
    }
  }
  class PingServer implements ServerLike {
    private handler: ((s: SocketLike) => void) | null = null;
    on(_event: "connection", handler: (socket: SocketLike) => void): void {
      this.handler = handler;
    }
    connect(): PingSocket {
      const s = new PingSocket();
      this.handler?.(s);
      return s;
    }
  }
  function timers() {
    const armed: Array<{ fn: () => void; ms: number; live: boolean }> = [];
    return {
      set: (fn: () => void, ms: number) => {
        const t = { fn, ms, live: true };
        armed.push(t);
        return t;
      },
      clear: (h: unknown) => {
        (h as { live: boolean }).live = false;
      },
      fire: () => armed.filter((t) => t.live).forEach((t) => t.fn()),
      armed,
    };
  }

  it("pings every open attachment on each interval, and stops pinging one that closed", () => {
    const server = new PingServer();
    const t = timers();
    const rv = createRendezvous({ server, timers: t, keepaliveMs: 30_000 });
    const a = server.connect();
    a.receive(hello("room"));
    const b = server.connect();
    b.receive(hello("room"));
    expect(t.armed.some((x) => x.ms === 30_000)).toBe(true);
    t.fire();
    expect([a.pings, b.pings]).toEqual([1, 1]);
    b.drop();
    t.fire();
    expect([a.pings, b.pings]).toEqual([2, 1]);
    rv.close();
    expect(t.armed.every((x) => !x.live)).toBe(true);
  });

  it("the default interval is well inside a 600 s proxy idle limit", () => {
    const server = new PingServer();
    const t = timers();
    createRendezvous({ server, timers: t });
    const ms = t.armed[0]?.ms ?? Infinity;
    expect(ms).toBeLessThanOrEqual(60_000);
  });
});

// A holder that is gone without saying so (measured live: one visitor held a room for hours after its
// browser was swiped away, and every later visitor was sent to it). Two ways of being gone: the connection is
// dead, so no ping is answered; or the page is frozen and its browser still answers pings, so only a question the
// page itself must answer shows it.
describe("a holder that is gone without saying so", () => {
  class LiveSocket extends FakeSocket {
    pings = 0;
    terminated = false;
    /** Whether this socket's far end answers a ping. */
    answers = true;
    ping(): void {
      this.pings += 1;
      if (this.answers) this.pong();
    }
    pong(): void {
      (this as unknown as { emit(event: string): void }).emit("pong");
    }
    terminate(): void {
      this.terminated = true;
      this.drop();
    }
  }
  class LiveServer implements ServerLike {
    private handler: ((s: SocketLike) => void) | null = null;
    on(_event: "connection", handler: (socket: SocketLike) => void): void {
      this.handler = handler;
    }
    connect(): LiveSocket {
      const s = new LiveSocket();
      this.handler?.(s);
      return s;
    }
  }
  function world() {
    const armed: Array<{ fn: () => void; ms: number; live: boolean }> = [];
    const timers = {
      set: (fn: () => void, ms: number) => {
        const t = { fn, ms, live: true };
        armed.push(t);
        return t;
      },
      clear: (h: unknown) => {
        (h as { live: boolean }).live = false;
      },
    };
    let at = 0;
    const server = new LiveServer();
    let n = 0;
    const lines: string[] = [];
    const rv = createRendezvous({ server, timers, nonce: () => `h${(n += 1)}`, now: () => at, log: (l) => void lines.push(l) });
    /** Move the clock on and fire every interval that is due at least once in that time. */
    const pass = (ms: number): void => {
      at += ms;
      armed.filter((t) => t.live && t.ms <= ms).forEach((t) => t.fn());
    };
    const join = (session = "room"): { s: LiveSocket; reply: Envelope } => {
      const s = server.connect();
      s.receive(hello(session));
      return { s, reply: s.last()! };
    };
    return { server, rv, pass, join, lines, armed };
  }

  it("a holder whose connection is dead answers no ping: it is let go, and the next visitor holds", () => {
    const w = world();
    const holder = w.join();
    expect(holder.reply.type).toBe("rendezvous/hold");
    holder.s.answers = false;
    w.pass(15_000); // pinged, no answer
    expect(holder.s.terminated).toBe(false);
    w.pass(15_000); // the ping before went unanswered
    expect(holder.s.terminated).toBe(true);
    expect(w.lines.some((l) => /h1 left; room has no authority/.test(l))).toBe(true);
    expect(w.join().reply.type).toBe("rendezvous/hold");
  });

  it("an attachment that answers its pings is kept, however long it stays", () => {
    const w = world();
    const holder = w.join();
    for (let i = 0; i < 20; i += 1) w.pass(15_000);
    expect(holder.s.terminated).toBe(false);
    expect(w.join().reply.type).toBe("rendezvous/join");
  });

  it("the default interval lets a dead holder go within half a minute", () => {
    const w = world();
    expect(Math.min(...w.armed.map((t) => t.ms).filter((ms) => ms >= 5_000))).toBeLessThanOrEqual(15_000);
  });

  it("a holder whose page is frozen answers pings and not an offer: it is closed, and so is the joiner waiting on it, and the next visitor holds", () => {
    const w = world();
    const holder = w.join();
    const joiner = w.join();
    expect(joiner.reply.type).toBe("rendezvous/join");
    joiner.s.receive(frame("signal/offer", { to: "h1", sdp: "v=0 offer" }));
    expect(holder.s.last()?.type).toBe("signal/offer");
    w.pass(4_000);
    expect(holder.s.closed).toBeNull();
    w.pass(1_000);
    // Five seconds with no answer from a page that had only to answer.
    expect(holder.s.closed).not.toBeNull();
    expect(joiner.s.closed).not.toBeNull();
    expect(w.lines.some((l) => /h1 did not answer an offer/.test(l))).toBe(true);
    const next = w.join();
    expect(next.reply.type).toBe("rendezvous/hold");
    // The one that held is told nothing more, and holds nothing.
    expect(w.rv.stats()).toEqual({ attachments: 1, sessions: 1 });
  });

  it("a holder that answers the offer is left alone, whatever becomes of the path afterwards", () => {
    const w = world();
    const holder = w.join();
    const joiner = w.join();
    joiner.s.receive(frame("signal/offer", { to: "h1", sdp: "v=0 offer" }));
    w.pass(2_000);
    holder.s.receive(frame("signal/answer", { to: "h2", sdp: "v=0 answer" }));
    for (let i = 0; i < 10; i += 1) w.pass(5_000);
    expect(holder.s.closed).toBeNull();
    expect(joiner.s.closed).toBeNull();
    expect(w.join().reply.type).toBe("rendezvous/join");
  });

  it("a joiner that leaves before it is answered is not held against the holder", () => {
    const w = world();
    const holder = w.join();
    const joiner = w.join();
    joiner.s.receive(frame("signal/offer", { to: "h1", sdp: "v=0 offer" }));
    w.pass(1_000);
    joiner.s.drop();
    for (let i = 0; i < 4; i += 1) w.pass(5_000);
    expect(holder.s.closed).toBeNull();
  });
});
