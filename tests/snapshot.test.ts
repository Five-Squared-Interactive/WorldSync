// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The snapshot an authority serves over the ops channel (§6, §9's
 * `snapshot/data`), and the loop it closes in peer mode.
 *
 * In peer-authority mode `snapshot/data` is the only snapshot a client
 * receives, and the replica a client keeps from it is what it would assume a
 * session with. So this file runs the whole loop with real parts: an authority
 * serves, a client reassembles and keeps its replica, that client takes the
 * session over, and its own snapshot carries the same stamps.
 *
 * What the body must hold, per §9: every path with the `wid` and `seq` of its
 * last write. What the floors must be: the runtime's retention floor, and
 * `"none"` for the payload's tombstone floor, since this payload ships no
 * tombstones; both `"none"` at an authority holding no runtime.
 */
import { describe, expect, it } from "vitest";
import { MAX_FRAME_BYTES, PROTOCOL_VERSION, encodeFrame, utf8ByteLength, type Envelope, type MessageType } from "../src/codec.js";
import type { Effect } from "../src/effects.js";
import type { HostCapabilities, VerifiedPrincipal } from "../src/host.js";
import { createAuthority, type Authority, type AuthorityOptions } from "../src/authority.js";
import { createClient } from "../src/client.js";
import { createWriter } from "../src/writer.js";
import { readSnapshotBody, SNAPSHOT_PART_CHARS } from "../src/snapshot.js";
import type { RuntimeSeam } from "../src/runtime.js";

function fakeHost() {
  let n = 0;
  const capabilities: HostCapabilities = { now: () => 1_000, nonce: () => `n${(n += 1)}` };
  return {
    capabilities,
    verifyPrincipal: (credential: unknown): VerifiedPrincipal | null =>
      typeof credential === "string" && credential.length > 0 ? { principal: credential, individuates: true } : null,
  };
}

const wire = (type: MessageType, body: Record<string, unknown> = {}): string =>
  encodeFrame({ v: PROTOCOL_VERSION, type, body });
const hello = (credential: string, extra: Record<string, unknown> = {}): string =>
  wire("session/hello", { v: PROTOCOL_VERSION, channels: ["ops"], credential, ...extra });
const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const ofType = (effects: readonly Effect[], type: MessageType): Envelope[] => frames(effects).filter((f) => f.type === type);

function room(over: Partial<AuthorityOptions> = {}): Authority {
  const authority = createAuthority({ session: "room-1", snapshotFrom: "ops", host: fakeHost(), ...over });
  authority.start();
  return authority;
}

/** Concatenate a snapshot's parts in order, checking each is within the frame cap and numbered as a whole. */
function reassemble(parts: Envelope[]): string {
  parts.forEach((part, i) => {
    expect(utf8ByteLength(encodeFrame(part))).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(part.body["part"]).toBe(i);
    expect(part.body["of"]).toBe(parts.length);
  });
  return parts.map((part) => part.body["body"] as string).join("");
}

describe("an ops-channel authority serves its snapshot", () => {
  it("answers snapshot/request with every path's last write, its wid and its seq", () => {
    const a = room();
    a.deliver("ann", hello("ann"));
    const applied = ofType(a.deliver("ann", wire("op/submit", { rid: "o1", path: "entities/door", intent: { open: true } })), "op/apply")[0]!;
    a.deliver("ann", wire("op/submit", { rid: "o2", path: "entities/lamp", intent: { on: 1 } }));
    const relit = ofType(a.deliver("ann", wire("op/submit", { rid: "o3", path: "entities/lamp", intent: { on: 2 } })), "op/apply")[0]!;

    const parts = ofType(a.deliver("ann", wire("snapshot/request", { rid: "s1" })), "snapshot/data");
    expect(parts).toHaveLength(1);
    expect(parts[0]!.body).toMatchObject({ rid: "s1", world_seq: 3, part: 0, of: 1, committed: [] });
    expect(readSnapshotBody(reassemble(parts))).toEqual(
      new Map([
        ["entities/door", { seq: applied.body["seq"], wid: applied.body["wid"], intent: { open: true } }],
        ["entities/lamp", { seq: relit.body["seq"], wid: relit.body["wid"], intent: { on: 2 } }],
      ]),
    );
  });

  it("serves the committed window as checkpoint/accept bodies", () => {
    const a = room();
    a.deliver("ann", hello("ann"));
    a.deliver("ann", wire("op/submit", { rid: "o1", path: "entities/a", intent: 1 }));
    a.deliver("ann", wire("checkpoint/propose", { rid: "c1", based_on: { epoch: 0, seq: 1 }, state_ref: "s1" }));
    const [part] = ofType(a.deliver("ann", wire("snapshot/request", { rid: "s1" })), "snapshot/data");
    expect(part!.body["committed"]).toEqual([{ epoch: 0, world_seq: 1, state_ref: "s1" }]);
  });

  it("with no runtime, reports \"none\" for both floors", () => {
    const a = room();
    a.deliver("ann", hello("ann"));
    const [part] = ofType(a.deliver("ann", wire("snapshot/request", { rid: "s1" })), "snapshot/data");
    expect(part!.body).toMatchObject({ tombstone_floor: "none", retention_floor: "none" });
  });

  it("with a runtime, reports its retention floor, and \"none\" for a payload that ships no tombstones", () => {
    const runtime: RuntimeSeam = {
      can: () => true,
      readPath: () => ({ state: "absent", seq: 0 }),
      retentionFloor: () => 40,
    };
    const a = room({ runtime });
    a.deliver("ann", hello("ann"));
    const [part] = ofType(a.deliver("ann", wire("snapshot/request", { rid: "s1" })), "snapshot/data");
    expect(part!.body).toMatchObject({ tombstone_floor: "none", retention_floor: 40 });
  });

  it("splits a large snapshot into ordered parts, each within the frame cap", () => {
    const a = room();
    a.deliver("ann", hello("ann"));
    // Quotes and backslashes double when the body is carried as a string, and non-ASCII takes three bytes each.
    const heavy = `"\\é`.repeat(700);
    for (let i = 0; i < 120; i++) a.deliver("ann", wire("op/submit", { rid: `o${i}`, path: `entities/e${i}`, intent: heavy }));
    const parts = ofType(a.deliver("ann", wire("snapshot/request", { rid: "s1" })), "snapshot/data");
    expect(parts.length).toBeGreaterThan(1);
    const paths = readSnapshotBody(reassemble(parts));
    expect(paths?.size).toBe(120);
    expect(paths?.get("entities/e7")?.intent).toBe(heavy);
    expect(SNAPSHOT_PART_CHARS).toBeGreaterThan(0);
  });

  it("refuses a request with no rid, which nothing could reassemble by", () => {
    const a = room();
    a.deliver("ann", hello("ann"));
    expect(frames(a.deliver("ann", wire("snapshot/request", {})))).toEqual([
      { v: PROTOCOL_VERSION, type: "error/notice", body: { code: "INVALID_MESSAGE", detail: "snapshot/request needs a rid" } },
    ]);
  });
});

describe("the loop peer mode closes: serve, keep, assume, serve again", () => {
  it("a client's replica of the snapshot and what followed is what its successor serves, with \"none\" for both floors", () => {
    const runtime: RuntimeSeam = { can: () => true, readPath: () => ({ state: "absent", seq: 0 }), retentionFloor: () => 40 };
    const ann = room({ runtime });
    ann.deliver("ann", hello("ann"));
    ann.deliver("ann", wire("op/submit", { rid: "o1", path: "entities/a", intent: "first" }));
    ann.deliver("ann", wire("checkpoint/propose", { rid: "c1", based_on: { epoch: 0, seq: 1 }, state_ref: "s1" }));

    // Cy attaches and keeps what it is sent: the welcome, the snapshot, then every op ordered after it.
    const cy = createClient({ credential: "cy" });
    const writer = createWriter();
    const take = (effects: readonly Effect[], socket: string) =>
      effects
        .filter((e) => e.kind === "publish" || (e.kind === "send" && e.to === socket))
        .forEach((e) => {
          if (e.kind !== "publish" && e.kind !== "send") return;
          cy.receive(encodeFrame(e.frame)).forEach((event) => writer.observe(event));
        });
    take(ann.deliver("cy", cy.hello()), "cy");
    take(ann.deliver("cy", wire("snapshot/request", { rid: "s1" })), "cy");
    expect(writer.floors()).toEqual({ tombstone: "none", retention: 40 });
    take(ann.deliver("ann", wire("op/submit", { rid: "o2", path: "entities/b", intent: "second" })), "cy");

    const replica = writer.replica();
    expect(Object.keys(replica.paths)).toEqual(["entities/a", "entities/b"]);
    expect(replica.committed).toEqual([{ epoch: 0, world_seq: 1, state_ref: "s1" }]);

    // Ann's tab goes. Cy takes the session over with no runtime of its own.
    const me = cy.roster().find((e) => e.member === cy.member())!;
    const successor = createAuthority({
      session: "room-1",
      snapshotFrom: "ops",
      host: fakeHost(),
      assume: { epoch: 1, lastSeq: 2, own: me, inherited: cy.roster(), departed: 0, replica },
    });
    successor.start();
    expect(ofType(successor.deliver("eve", hello("eve")), "session/welcome")).toHaveLength(1);
    const [part] = ofType(successor.deliver("eve", wire("snapshot/request", { rid: "s2" })), "snapshot/data");
    expect(part!.body).toMatchObject({ world_seq: 2, committed: replica.committed, tombstone_floor: "none", retention_floor: "none" });
    expect(Object.fromEntries(readSnapshotBody(part!.body["body"] as string)!)).toEqual(replica.paths);
  });
});
