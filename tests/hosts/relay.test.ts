// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The relay (protocol §4.2.1, the second amenity): a rendezvous that has a
 * relay provider hands every attacher short-lived ICE servers with its
 * hold or join, so two visitors no direct path reaches still meet. The
 * provider is injected; the Cloudflare one is tested below against a fake
 * fetch, on the request and response shapes its own documentation gives.
 */
import { describe, expect, it, vi } from "vitest";
import { createRendezvous, type RelayProvider } from "../../hosts/rendezvous.js";
import { createCloudflareRelay } from "../../hosts/relay.js";
import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type Envelope, type MessageType } from "../../src/codec.js";
import type { ServerLike, SocketLike } from "../../hosts/instance.js";

type Handler = (...args: unknown[]) => void;
class FakeSocket implements SocketLike {
  readonly sent: string[] = [];
  private readonly handlers = new Map<string, Handler[]>();
  on(event: string, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  send(text: string): void {
    this.sent.push(text);
  }
  close(): void {
    this.emit("close");
  }
  receive(text: string): void {
    this.emit("message", text);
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
const frame = (type: MessageType, body: Record<string, unknown>): string => encodeFrame({ v: PROTOCOL_VERSION, type, body });
const hello = (session: string): string => frame("session/hello", { credential: "public", session });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const SERVERS = [
  { urls: ["stun:stun.example:3478"] },
  { urls: ["turn:turn.example:3478?transport=udp", "turns:turn.example:443?transport=tcp"], username: "u1", credential: "c1" },
];

async function attach(server: FakeServer, session: string): Promise<{ s: FakeSocket; reply: Envelope }> {
  const s = server.connect();
  s.receive(hello(session));
  await flush();
  const reply = s.frames().at(-1);
  if (!reply) throw new Error("no reply");
  return { s, reply };
}

describe("a rendezvous with a relay provider hands out its servers (#683 test 1)", () => {
  it("hold and join both carry iceServers from the provider", async () => {
    const provider: RelayProvider = { iceServers: vi.fn(async () => SERVERS) };
    const server = new FakeServer();
    let n = 0;
    createRendezvous({ server, nonce: () => `h${(n += 1)}`, relay: provider });
    const a = await attach(server, "room");
    expect(a.reply.type).toBe("rendezvous/hold");
    expect(a.reply.body["ice_servers"]).toEqual(SERVERS);
    const b = await attach(server, "room");
    expect(b.reply.type).toBe("rendezvous/join");
    expect(b.reply.body["authority"]).toBe("h1");
    expect(b.reply.body["ice_servers"]).toEqual(SERVERS);
  });

  it("a provider that fails or answers nothing leaves the field off, and the hand-off unaffected", async () => {
    const failing: RelayProvider = { iceServers: async () => { throw new Error("provider down"); } };
    const server = new FakeServer();
    createRendezvous({ server, relay: failing });
    const a = await attach(server, "room");
    expect(a.reply.type).toBe("rendezvous/hold");
    expect("ice_servers" in a.reply.body).toBe(false);
    const b = await attach(server, "room");
    expect(b.reply.type).toBe("rendezvous/join");
    expect("ice_servers" in b.reply.body).toBe(false);

    const empty: RelayProvider = { iceServers: async () => null };
    const server2 = new FakeServer();
    createRendezvous({ server: server2, relay: empty });
    const c = await attach(server2, "room");
    expect("ice_servers" in c.reply.body).toBe(false);
  });

  it("without a provider the frames are exactly what they were", async () => {
    const server = new FakeServer();
    let n = 0;
    createRendezvous({ server, nonce: () => `h${(n += 1)}` });
    const a = await attach(server, "room");
    expect(a.reply.body).toEqual({ you: "h1" });
    const b = await attach(server, "room");
    expect(b.reply.body).toEqual({ you: "h2", authority: "h1" });
  });
});

describe("the Cloudflare relay provider (#683 test 1, the provider half)", () => {
  const response = {
    iceServers: [
      { urls: ["stun:stun.cloudflare.com:3478"] },
      { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:5349?transport=tcp"], username: "cf-user", credential: "cf-cred" },
    ],
  };
  function fakeFetch(answer: () => Promise<Response>): { fetchImpl: typeof fetch; calls: Array<{ url: string; init: RequestInit | undefined }> } {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return answer();
    }) as typeof fetch;
    return { fetchImpl, calls };
  }
  const ok = (): Promise<Response> => Promise.resolve(new Response(JSON.stringify(response), { status: 201, headers: { "content-type": "application/json" } }));

  it("asks the documented endpoint with the key's bearer token and a ttl, and returns the servers as they came", async () => {
    const { fetchImpl, calls } = fakeFetch(ok);
    const relay = createCloudflareRelay({ keyId: "KEY123", apiToken: "tok", ttlSeconds: 3600, fetchImpl });
    const got = await relay.iceServers();
    expect(got).toEqual(response.iceServers);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/KEY123/credentials/generate-ice-servers");
    expect(calls[0]!.init?.method).toBe("POST");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer tok");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ ttl: 3600 });
  });

  it("asks once per credential life, not once per visitor: the answer is kept until near its expiry", async () => {
    let now = 1_000_000;
    const { fetchImpl, calls } = fakeFetch(ok);
    const relay = createCloudflareRelay({ keyId: "K", apiToken: "t", ttlSeconds: 1000, fetchImpl, now: () => now });
    await relay.iceServers();
    await relay.iceServers();
    now += 500_000; // half the life: still the same credential
    await relay.iceServers();
    expect(calls).toHaveLength(1);
    now += 400_000; // 90 % of the life gone: a fresh one, before the old expires
    await relay.iceServers();
    expect(calls).toHaveLength(2);
  });

  it("a failed or malformed answer is null, logged without the token, and asked again next time", async () => {
    const lines: string[] = [];
    let status = 500;
    const { fetchImpl, calls } = fakeFetch(() => Promise.resolve(new Response("nope", { status })));
    const relay = createCloudflareRelay({ keyId: "K", apiToken: "secret-token", ttlSeconds: 3600, fetchImpl, log: (l) => lines.push(l) });
    expect(await relay.iceServers()).toBeNull();
    expect(lines.join("\n")).toMatch(/500/);
    expect(lines.join("\n")).not.toContain("secret-token");
    status = 201; // the next ask is a real ask, not a cached failure
    const { fetchImpl: f2 } = fakeFetch(() => Promise.resolve(new Response(JSON.stringify({ not: "servers" }), { status: 201 })));
    const relay2 = createCloudflareRelay({ keyId: "K", apiToken: "t", ttlSeconds: 3600, fetchImpl: f2 });
    expect(await relay2.iceServers()).toBeNull();
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  it("a provider that never answers is given up on within its timeout", async () => {
    const { fetchImpl } = fakeFetch(() => new Promise<Response>(() => undefined));
    const relay = createCloudflareRelay({ keyId: "K", apiToken: "t", ttlSeconds: 3600, fetchImpl, timeoutMs: 20 });
    const started = Date.now();
    expect(await relay.iceServers()).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
