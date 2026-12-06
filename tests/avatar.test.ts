// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * A member's avatar (protocol §4.6; design §9): an optional presentation
 * field beside `tag?`. A member presents it in its hello; the authority keeps
 * it on the roster entry only when it is an absolute https URL of at most
 * 2048 characters, and every member learns it with the roster. It is never
 * an identity and never compared.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, decodeFrame, encodeFrame, type Envelope, type MessageType } from "../src/codec.js";
import type { Effect } from "../src/effects.js";
import type { HostCapabilities, VerifiedPrincipal } from "../src/host.js";
import { createAuthority } from "../src/authority.js";
import { createClient } from "../src/client.js";

const AVATAR = "https://files.example.test/avatars/k3j4.glb";

function authority() {
  let n = 0;
  const capabilities: HostCapabilities = { now: () => 1_000, nonce: () => `n${(n += 1)}` };
  return createAuthority({
    session: "room-1",
    snapshotFrom: "https://example.test/world/snapshot.json",
    host: {
      capabilities,
      verifyPrincipal: (credential: unknown): VerifiedPrincipal | null =>
        typeof credential === "string" && credential.length > 0 ? { principal: credential, individuates: true } : null,
    },
  });
}

const wire = (type: MessageType, body: Record<string, unknown> = {}): string => encodeFrame({ v: PROTOCOL_VERSION, type, body });
const hello = (credential: string, extra: Record<string, unknown> = {}) =>
  wire("session/hello", { v: PROTOCOL_VERSION, channels: ["ops"], credential, ...extra });
const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const body = (effects: readonly Effect[], type: MessageType) => frames(effects).find((f) => f.type === type)!.body;
const rosterOf = (effects: readonly Effect[]) => body(effects, "session/welcome")["roster"] as Array<Record<string, unknown>>;

describe("a member's avatar reaches everyone through the roster", () => {
  it("is kept from the hello, and carried in presence/join and every later welcome", () => {
    const a = authority();
    const joined = a.deliver("sock-A", hello("alice", { tag: "Alice", avatar: AVATAR }));
    expect(body(joined, "presence/join")).toMatchObject({ tag: "Alice", avatar: AVATAR });
    const later = a.deliver("sock-B", hello("bob"));
    const alice = rosterOf(later).find((r) => r["principal"] === "alice")!;
    expect(alice["avatar"]).toBe(AVATAR);
    // Bob brought none: no key at all, not an empty one.
    const bob = rosterOf(later).find((r) => r["principal"] === "bob")!;
    expect("avatar" in bob).toBe(false);
  });

  it("is dropped, never altered, when it is not an absolute https URL of at most 2048 characters", () => {
    const refused = [
      "http://files.example.test/a.glb",
      "javascript:alert(1)",
      "avatars/a.glb",
      "//files.example.test/a.glb",
      `https://files.example.test/${"x".repeat(2048)}.glb`,
      "https://exa mple.test/a.glb",
      42,
      null,
      { url: AVATAR },
    ];
    for (const avatar of refused) {
      const a = authority();
      const join = body(a.deliver("sock-A", hello("alice", { avatar })), "presence/join");
      expect("avatar" in join, String(avatar)).toBe(false);
    }
    const exactly = `https://f.test/${"x".repeat(2048 - "https://f.test/".length)}`;
    expect(exactly.length).toBe(2048);
    const a = authority();
    expect(body(a.deliver("sock-A", hello("alice", { avatar: exactly })), "presence/join")["avatar"]).toBe(exactly);
  });

  it("is never compared: two members wearing the same avatar are two members", () => {
    const a = authority();
    const one = body(a.deliver("sock-A", hello("alice", { avatar: AVATAR })), "presence/join")["member"];
    const two = body(a.deliver("sock-B", hello("bob", { avatar: AVATAR })), "presence/join")["member"];
    expect(one).not.toBe(two);
  });
});

describe("the client presents its avatar and reads everyone's", () => {
  it("sends avatar in its hello when given one, and no key otherwise", () => {
    const hello = (c: ReturnType<typeof createClient>) => {
      const decoded = decodeFrame(c.hello());
      if (!decoded.ok) throw new Error("bad frame");
      return decoded.envelope.body;
    };
    expect(hello(createClient({ credential: "c", avatar: AVATAR }))["avatar"]).toBe(AVATAR);
    expect("avatar" in hello(createClient({ credential: "c" }))).toBe(false);
  });

  it("keeps each roster entry's avatar from the welcome and from presence/join", () => {
    const a = authority();
    const alice = createClient({ credential: "alice", avatar: AVATAR });
    const bob = createClient({ credential: "bob" });
    // Each effect goes where the authority addressed it: a send to its socket, a publish to everyone.
    const route = (effects: readonly Effect[]) => {
      for (const e of effects) {
        if (!("frame" in e)) continue;
        const text = encodeFrame(e.frame);
        if (e.kind === "send") (e.to === "sock-A" ? alice : bob).receive(text);
        else if (e.kind === "publish") for (const c of [alice, bob]) c.receive(text);
      }
    };
    route(a.deliver("sock-A", alice.hello()));
    route(a.deliver("sock-B", bob.hello()));
    const fromBob = bob.roster().find((r) => r.principal === "alice")!;
    expect(fromBob.avatar).toBe(AVATAR);
    const bobSeenByAlice = alice.roster().find((r) => r.principal === "bob")!;
    expect(bobSeenByAlice.avatar).toBeUndefined();
  });
});
