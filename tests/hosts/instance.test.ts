// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The instance host: "a long-lived process, plain WebSocket
 * server, in-memory state".
 *
 * The first host adapter, and the one that proves the seam: the engine is
 * one artifact, "a mode is a host adapter plus a deployment choice, never
 * a build flavour" (C5). Everything platform-aware is here — sockets,
 * timers, the clock, the nonce — and nothing else is.
 *
 * Two tiers. The STRUCTURAL tier drives the host with a fake server that
 * exposes the four things a WebSocket server exposes, so every branch is
 * reachable without a port. The REAL tier opens a `ws` server on an
 * ephemeral port and attaches two real sockets, each driven by the engine's
 * own `createClient`, so the whole path — text on a wire, both directions,
 * two participants — is exercised as a shell would exercise it. A host
 * that passes the first and not the second is a host that was written
 * against its own fake.
 */
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createClient, type ClientEvent } from "../../src/client.js";
import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type Envelope, type MessageType } from "../../src/codec.js";
import { createInstanceHost, writerOnlyRoom, type InstanceHost, type ServerLike, type SocketLike } from "../../hosts/instance.js";

// ---------------------------------------------------------------------------
// The structural fake: a server that emits connections, and sockets that
// record what was sent to them and can be closed from either side.
// ---------------------------------------------------------------------------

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
    this.closed = { code, reason };
    this.emit("close");
  }
  /** The far end sent a frame. */
  receive(text: string): void {
    this.emit("message", Buffer.from(text, "utf8"));
  }
  /** The far end vanished. */
  drop(): void {
    this.emit("close");
  }
  private emit(event: string, ...args: unknown[]): void {
    for (const h of this.handlers.get(event) ?? []) h(...args);
  }
  frames(): Envelope[] {
    return this.sent.map((t) => {
      const r = decodeFrame(t);
      if (!r.ok) throw new Error(`the host sent a frame the codec refuses: ${r.code}`);
      return r.envelope;
    });
  }
  types(): MessageType[] {
    return this.frames().map((f) => f.type);
  }
}

class FakeServer implements ServerLike {
  private readonly handlers: Array<(socket: SocketLike) => void> = [];
  on(event: "connection", handler: (socket: SocketLike) => void): void {
    if (event === "connection") this.handlers.push(handler);
  }
  connect(): FakeSocket {
    const socket = new FakeSocket();
    for (const h of this.handlers) h(socket);
    return socket;
  }
}

/** Fake timers: nothing fires until a test fires it. */
function fakeTimers() {
  const pending: Array<{ fn: () => void; atMs: number }> = [];
  return {
    pending,
    timers: {
      set(fn: () => void, delayMs: number): unknown {
        const entry = { fn, atMs: delayMs };
        pending.push(entry);
        return entry;
      },
      clear(handle: unknown): void {
        const i = pending.indexOf(handle as { fn: () => void; atMs: number });
        if (i >= 0) pending.splice(i, 1);
      },
    },
    fireAll(): void {
      const due = pending.splice(0);
      for (const t of due) t.fn();
    },
  };
}

const wire = (type: MessageType, body: Record<string, unknown> = {}): string =>
  encodeFrame({ v: PROTOCOL_VERSION, type, body });
const hello = (credential: string, tag?: string): string =>
  wire("session/hello", tag === undefined ? { v: PROTOCOL_VERSION, channels: ["ops"], credential } : { v: PROTOCOL_VERSION, channels: ["ops"], credential, tag });

const hosts: InstanceHost[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.close();
});

function structuralHost(server: ServerLike, over: Partial<Parameters<typeof createInstanceHost>[0]> = {}) {
  let clock = 1_000;
  let n = 0;
  const timers = fakeTimers();
  const host = createInstanceHost({
    server,
    session: "room-1",
    snapshotFrom: "https://example.test/world/index.veml",
    now: () => clock,
    nonce: () => `n${(n += 1)}`,
    timers: timers.timers,
    ...over,
  });
  hosts.push(host);
  return { host, timers, advance: (ms: number) => (clock += ms) };
}

describe("the instance host over a structural server", () => {
  it("a socket that says hello is welcomed on that socket, and everyone hears the join", () => {
    const server = new FakeServer();
    structuralHost(server);
    const a = server.connect();
    a.receive(hello("alice"));
    expect(a.types()).toEqual(["session/welcome", "presence/join"]);

    const b = server.connect();
    b.receive(hello("bob"));
    // B got its welcome and its own join; A heard B's join too.
    expect(b.types()).toEqual(["session/welcome", "presence/join"]);
    expect(a.types()).toEqual(["session/welcome", "presence/join", "presence/join"]);
  });

  it("a publish reaches every SEATED socket, not a socket that never said hello", () => {
    const server = new FakeServer();
    structuralHost(server);
    const a = server.connect();
    a.receive(hello("alice"));
    const lurker = server.connect(); // connected, silent
    const b = server.connect();
    b.receive(hello("bob"));
    a.receive(wire("state/transform", { position: { x: 1, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
    expect(b.types()).toContain("state/transform");
    expect(lurker.sent).toEqual([]);
    // And the relay is stamped with A's member, which is what B's client keys on.
    const relayed = b.frames().find((f) => f.type === "state/transform")!;
    expect(relayed.body["member"]).toBe(1);
  });

  it("the transport's close is the liveness verdict: presence/leave { lost } to the others", () => {
    const server = new FakeServer();
    const { host } = structuralHost(server);
    const a = server.connect();
    a.receive(hello("alice"));
    const b = server.connect();
    b.receive(hello("bob"));
    a.drop();
    const leave = b.frames().find((f) => f.type === "presence/leave")!;
    expect(leave.body).toMatchObject({ member: 1, reason: "lost" });
    expect(host.roster().map((r) => r.member)).toEqual([0, 2]);
  });

  it("a frame the codec refuses is answered with error/notice on that socket, and the session survives", () => {
    const server = new FakeServer();
    structuralHost(server);
    const a = server.connect();
    a.receive("{nope");
    expect(a.types()).toEqual(["error/notice"]);
    a.receive(hello("alice"));
    expect(a.types()).toEqual(["error/notice", "session/welcome", "presence/join"]);
  });

  it("the sweep timer the engine arms is performed by the host and re-armed from the engine's next effect", () => {
    const server = new FakeServer();
    const { timers, advance } = structuralHost(server);
    // start() armed one timer.
    expect(timers.pending).toHaveLength(1);
    const a = server.connect();
    a.receive(hello("alice"));
    a.receive(wire("lease/take", { rid: "r1", path: "entities/table-1", ttl: 1_000 }));
    expect(a.types()).toContain("lease/grant");
    advance(1_500);
    timers.fireAll();
    // The lapse was broadcast, and the engine asked for the next sweep.
    expect(a.types()).toContain("lease/lapsed");
    expect(timers.pending).toHaveLength(1);
  });

  it("close() closes every socket and stops the timers", () => {
    const server = new FakeServer();
    const { host, timers } = structuralHost(server);
    const a = server.connect();
    a.receive(hello("alice"));
    host.close();
    expect(a.closed).not.toBeNull();
    expect(timers.pending).toHaveLength(0);
  });

  it("the credential verdict is the host's: the default is a public, non-individuating room", () => {
    const server = new FakeServer();
    const { host } = structuralHost(server);
    const a = server.connect();
    a.receive(hello("anything"));
    const entry = host.roster().find((r) => r.member === 1)!;
    expect(entry.individuates).toBe(false);
    // And an empty credential is refused, not seated.
    const b = server.connect();
    b.receive(wire("session/hello", { v: PROTOCOL_VERSION, channels: ["ops"], credential: "" }));
    expect(b.types()).toEqual(["session/deny"]);
    expect(b.frames()[0]!.body).toEqual({ code: "UNAUTHENTICATED" });
  });
});

// A tab holding a room that is about to go hands it on (design §3.3, graceful
// handoff): the members hear who takes the room over before it goes.
describe("handing the room on", () => {
  it("tells every member who takes over: the longest-present member other than the one leaving, at the next epoch", () => {
    const server = new FakeServer();
    const { host } = structuralHost(server);
    const own = server.connect(); // the leaving tab's own session
    own.receive(hello("public", "host"));
    const b = server.connect();
    b.receive(hello("public", "b"));
    const c = server.connect();
    c.receive(hello("public", "c"));
    const members = host.roster().map((e) => e.member).filter((m) => m !== 0);
    const [ownMember, bMember] = members;
    expect(host.handOff(own)).toBe(bMember);
    for (const s of [own, b, c]) {
      const told = s.frames().filter((f) => f.type === "authority/handoff");
      expect(told).toHaveLength(1);
      expect(told[0]!.body).toEqual({ to: bMember, epoch: 1, world_seq: 0 });
    }
    expect(ownMember).not.toBe(bMember);
  });

  it("with nobody else here, hands on to nobody and says nothing", () => {
    const server = new FakeServer();
    const { host } = structuralHost(server);
    const own = server.connect();
    own.receive(hello("public", "host"));
    expect(host.handOff(own)).toBeNull();
    expect(own.types()).not.toContain("authority/handoff");
  });
});

describe("a room only one writer may write in", () => {
  const SECRET = "the backend's credential, long enough";

  it("applies the writer's ops to everyone, and refuses every other member's, who still hear them", () => {
    const server = new FakeServer();
    structuralHost(server, writerOnlyRoom(SECRET));
    const writer = server.connect();
    writer.receive(hello(SECRET));
    const visitor = server.connect();
    visitor.receive(hello("public"));
    expect(visitor.types()).toContain("session/welcome");

    visitor.receive(wire("op/submit", { rid: "r1", path: "planet/area/pz-0-1/mapblock/0/0/0", intent: { version: 9 } }));
    expect(visitor.frames().at(-1)).toMatchObject({ type: "op/reject", body: { rid: "r1", code: "FORBIDDEN" } });
    expect(writer.types()).not.toContain("op/apply");

    writer.receive(wire("op/submit", { rid: "w1", path: "planet/area/pz-0-1/mapblock/0/0/0", intent: { version: 10 } }));
    expect(writer.types()).toContain("op/accept");
    expect(visitor.frames().find((f) => f.type === "op/apply")?.body).toMatchObject({ path: "planet/area/pz-0-1/mapblock/0/0/0", intent: { version: 10 } });
  });

  it("takes the credential only whole: a prefix, a longer one or another is a visitor", () => {
    const server = new FakeServer();
    structuralHost(server, writerOnlyRoom(SECRET));
    for (const c of [SECRET.slice(0, -1), `${SECRET}x`, "public"]) {
      const s = server.connect();
      s.receive(hello(c));
      s.receive(wire("op/submit", { rid: "r", path: "planet/x", intent: {} }));
      expect(s.frames().at(-1)).toMatchObject({ type: "op/reject", body: { code: "FORBIDDEN" } });
    }
  });

  it("refuses a credential too short to be a secret", () => {
    expect(() => writerOnlyRoom("short")).toThrow(/16/);
  });
});

// ---------------------------------------------------------------------------
// The real tier: a `ws` server on an ephemeral port, two real sockets, each
// driven by the engine's own client.
// ---------------------------------------------------------------------------

/** A real socket + the engine's client, with the events it produced. */
async function attach(url: string, credential: string, tag: string) {
  const client = createClient({ credential, tag });
  const events: ClientEvent[] = [];
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  socket.on("message", (data) => {
    events.push(...client.receive(data.toString()));
  });
  socket.send(client.hello());
  await until(() => events.some((e) => e.kind === "welcomed"));
  return { client, socket, events };
}

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("the instance host over a real WebSocket server", () => {
  it("two real clients see each other: join, a transform, and a leave", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const host = createInstanceHost({ server, session: "room-1", snapshotFrom: "https://example.test/world/index.veml" });
    hosts.push(host);
    // `ws` binds asynchronously; the address is null until it has.
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const { port } = server.address() as { port: number };
    const url = `ws://127.0.0.1:${port}/`;

    const alice = await attach(url, "cred-a", "Alice");
    const bob = await attach(url, "cred-b", "Bob");

    // Alice heard Bob arrive.
    await until(() => alice.events.some((e) => e.kind === "joined" && e.entry.tag === "Bob"));
    // Bob's welcome carried Alice.
    const bobWelcome = bob.events.find((e) => e.kind === "welcomed")!;
    expect(bobWelcome.kind === "welcomed" && bobWelcome.roster.some((r) => r.tag === "Alice")).toBe(true);

    // Alice moves; Bob sees it, stamped with Alice's member.
    const pose = { position: { x: 3, y: 0, z: -2 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
    alice.socket.send(alice.client.transform(pose)!);
    await until(() => bob.events.some((e) => e.kind === "transform"));
    const moved = bob.events.find((e) => e.kind === "transform")!;
    expect(moved).toMatchObject({ kind: "transform", member: alice.client.member(), ...pose });
    // And Alice did NOT see her own echo.
    expect(alice.events.some((e) => e.kind === "transform")).toBe(false);

    // Alice's socket dies; Bob is told she was lost.
    alice.socket.terminate();
    await until(() => bob.events.some((e) => e.kind === "left"));
    expect(bob.events.find((e) => e.kind === "left")).toMatchObject({ member: alice.client.member(), reason: "lost" });
    expect(bob.client.roster().some((r) => r.tag === "Alice")).toBe(false);

    bob.socket.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }, 15_000);
});

// A standing room is told a member left only when its connection closes. A phone that loses its network, or whose
// browser is closed, never closes it: without a check that member stays in the roster for ever, drawn where it
// stood and counted against the room's cap.
describe("a member whose connection is dead (#1058)", () => {
  class LiveSocket extends FakeSocket {
    pings = 0;
    terminated = false;
    answers = true;
    private pongs: Array<() => void> = [];
    override on(event: string, handler: (...args: never[]) => void): void {
      if (event === "pong") this.pongs.push(handler as () => void);
      else (FakeSocket.prototype.on as (e: string, h: unknown) => void).call(this, event, handler);
    }
    ping(): void {
      this.pings += 1;
      if (this.answers) for (const h of this.pongs) h();
    }
    terminate(): void {
      this.terminated = true;
      this.close(1006);
    }
  }
  class LiveServer implements ServerLike {
    private handler: ((s: SocketLike) => void) | null = null;
    on(_event: "connection", handler: (socket: SocketLike) => void): void {
      this.handler = handler;
    }
    connect(): LiveSocket {
      const s = new LiveSocket();
      this.handler?.(s as unknown as SocketLike);
      return s;
    }
  }
  function beats() {
    const armed: Array<{ fn: () => void; ms: number; live: boolean }> = [];
    return {
      intervals: {
        set: (fn: () => void, ms: number) => {
          const t = { fn, ms, live: true };
          armed.push(t);
          return t;
        },
        clear: (h: unknown) => void ((h as { live: boolean }).live = false),
      },
      beat: () => armed.filter((t) => t.live).forEach((t) => t.fn()),
      armed,
    };
  }

  it("answers no ping: it is ended at the next, leaves the roster, and the others are told", () => {
    const server = new LiveServer();
    const b = beats();
    const { host } = structuralHost(server, { intervals: b.intervals });
    const ann = server.connect();
    ann.receive(hello("public", "ann"));
    const bo = server.connect();
    bo.receive(hello("public", "bo"));
    const tags = (): string[] => host.roster().map((m) => m.tag ?? "").filter((t) => t !== "");
    expect(tags()).toEqual(["ann", "bo"]);
    bo.answers = false;
    b.beat();
    expect(bo.terminated).toBe(false);
    b.beat();
    expect(bo.terminated).toBe(true);
    expect(tags()).toEqual(["ann"]);
    expect(host.connections()).toBe(1);
    expect(ann.terminated).toBe(false);
  });

  it("a member that answers stays, however long", () => {
    const server = new LiveServer();
    const b = beats();
    const { host } = structuralHost(server, { intervals: b.intervals });
    const ann = server.connect();
    ann.receive(hello("public", "ann"));
    for (let i = 0; i < 50; i += 1) b.beat();
    expect(ann.terminated).toBe(false);
    expect(ann.pings).toBe(50);
    expect(host.roster().some((m) => m.tag === "ann")).toBe(true);
  });

  it("looks every 15 s by default, so a dead member is gone within half a minute, and stops looking when the room closes", () => {
    const server = new LiveServer();
    const b = beats();
    const { host } = structuralHost(server, { intervals: b.intervals });
    server.connect();
    expect(b.armed.map((t) => t.ms)).toEqual([15_000]);
    host.close();
    expect(b.armed.every((t) => !t.live)).toBe(true);
  });

  it("a room whose connections cannot be pinged (one held in a tab, over data channels) is not looked at", () => {
    const server = new FakeServer();
    const b = beats();
    structuralHost(server, { intervals: b.intervals });
    server.connect();
    expect(b.armed).toEqual([]);
  });
});
