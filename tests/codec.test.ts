// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The codec — the only module that sees bytes.
 *
 * Design §2: "rejects before anything stateful runs". So everything the
 * engine can refuse about a frame is refused here, and nothing below this
 * line has to defend itself: §8's envelope, §7's identifier grammar and
 * frame cap, and §9's message vocabulary.
 *
 * The tests are written against the DOCUMENT's rules rather than the
 * implementation's shape, which is why they name the section each one comes
 * from. When the Tier 1 amendment cuts §9 into the protocol spec, these are
 * the assertions that have to keep passing.
 */
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MESSAGES,
  PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  isMessageType,
  isValidIdentifier,
  decodeFrame,
  encodeFrame,
  type Envelope,
} from "../src/codec.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");

describe("the vocabulary (§9)", () => {
  it("is the 37 messages of the grammar, in 11 families", () => {
    expect(MESSAGES.length).toBe(37);
    const families = new Set(MESSAGES.map((m) => m.split("/")[0]));
    expect([...families].sort()).toEqual(
      ["authority", "checkpoint", "error", "lease", "op", "presence", "rendezvous", "session", "signal", "snapshot", "state"].sort(),
    );
  });

  it("is what the committed manifest says it is", () => {
    // The manifest is what arms the design document's grammar cross-check. If the code and
    // the manifest can disagree, the gate is checking the wrong thing.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(pkgRoot, "src", "engine-manifest.json"), "utf8"),
    ) as { messages: string[] };
    expect([...manifest.messages].sort()).toEqual([...MESSAGES].sort());
  });

  it("recognises exactly those and nothing else", () => {
    expect(isMessageType("session/hello")).toBe(true);
    expect(isMessageType("op/submit")).toBe(true);
    expect(isMessageType("session/goodbye")).toBe(false);
    expect(isMessageType("entity/create")).toBe(false); // 2.0's entity verbs are gone (§8)
    expect(isMessageType("")).toBe(false);
    expect(isMessageType("session/")).toBe(false);
    expect(isMessageType("/hello")).toBe(false);
  });
});

describe("the identifier grammar (§7)", () => {
  it("accepts 1 to 128 characters of the documented set", () => {
    for (const id of ["a", "A1", "room.main", "a_b-c:d", "x".repeat(128), "0"]) {
      expect(isValidIdentifier(id), id).toBe(true);
    }
  });

  it("refuses the empty string and anything past 128", () => {
    expect(isValidIdentifier("")).toBe(false);
    expect(isValidIdentifier("x".repeat(129))).toBe(false);
  });

  it("refuses characters outside the set", () => {
    for (const id of ["a b", "a/b", "a\\b", "a#b", "a\u0000b", "café", "a\nb", "a%b"]) {
      expect(isValidIdentifier(id), JSON.stringify(id)).toBe(false);
    }
  });

  it("refuses the prototype-pollution names, in any case", () => {
    // §7 names these three explicitly and says case-insensitively.
    for (const id of ["__proto__", "constructor", "prototype", "__PROTO__", "Constructor", "ProtoType"]) {
      expect(isValidIdentifier(id), id).toBe(false);
    }
  });
});

describe("the envelope (§8)", () => {
  const hello: Envelope = { v: PROTOCOL_VERSION, type: "session/hello", body: { v: 3, channels: ["ops"] } };

  it("round-trips a message", () => {
    const decoded = decodeFrame(encodeFrame(hello));
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.envelope).toEqual(hello);
  });

  it("carries seq on authority-ordered messages and rid on request/response pairs", () => {
    const applied: Envelope = { v: PROTOCOL_VERSION, type: "op/apply", body: {}, seq: 12 };
    const accepted: Envelope = { v: PROTOCOL_VERSION, type: "op/accept", body: {}, rid: "r1" };
    for (const e of [applied, accepted]) {
      const d = decodeFrame(encodeFrame(e));
      expect(d.ok).toBe(true);
      if (d.ok) expect(d.envelope).toEqual(e);
    }
  });

  it("says the version is an integer, negotiated once at hello", () => {
    expect(Number.isInteger(PROTOCOL_VERSION)).toBe(true);
    expect(PROTOCOL_VERSION).toBe(3);
  });
});

describe("what the codec refuses, before anything stateful runs (§2, §7)", () => {
  const bad = (frame: string, code: string): void => {
    const d = decodeFrame(frame);
    expect(d.ok, `expected refusal of ${frame.slice(0, 60)}`).toBe(false);
    if (!d.ok) expect(d.code).toBe(code);
  };

  it("refuses a frame over 64 KiB", () => {
    expect(MAX_FRAME_BYTES).toBe(64 * 1024);
    const huge = JSON.stringify({ v: 3, type: "presence/chat", body: { text: "x".repeat(MAX_FRAME_BYTES) } });
    bad(huge, "PAYLOAD_TOO_LARGE");
  });

  it("measures the cap in BYTES, not characters", () => {
    // A frame of 40k astral-plane characters is well over 64 KiB encoded
    // while being under it by `length`. Counting characters would let a
    // frame twice the cap through.
    const text = "\u{1F600}".repeat(20_000);
    const frame = JSON.stringify({ v: 3, type: "presence/chat", body: { text } });
    expect(frame.length).toBeLessThan(MAX_FRAME_BYTES);
    expect(Buffer.byteLength(frame, "utf8")).toBeGreaterThan(MAX_FRAME_BYTES);
    bad(frame, "PAYLOAD_TOO_LARGE");
  });

  it("refuses malformed JSON", () => {
    bad("{not json", "MALFORMED");
    bad("", "MALFORMED");
    bad("[1,2,3]", "MALFORMED"); // an array is not an envelope
    bad("null", "MALFORMED");
    bad('"a string"', "MALFORMED");
  });

  it("refuses an unknown message type", () => {
    bad(JSON.stringify({ v: 3, type: "session/goodbye", body: {} }), "UNKNOWN_TYPE");
    bad(JSON.stringify({ v: 3, type: 42, body: {} }), "UNKNOWN_TYPE");
    bad(JSON.stringify({ v: 3, body: {} }), "UNKNOWN_TYPE");
  });

  it("refuses a wrong or missing protocol version", () => {
    bad(JSON.stringify({ v: 2, type: "session/hello", body: {} }), "VERSION_MISMATCH");
    bad(JSON.stringify({ type: "session/hello", body: {} }), "VERSION_MISMATCH");
    bad(JSON.stringify({ v: "3", type: "session/hello", body: {} }), "VERSION_MISMATCH");
  });

  it("refuses a missing or non-object body", () => {
    bad(JSON.stringify({ v: 3, type: "session/hello" }), "MALFORMED");
    bad(JSON.stringify({ v: 3, type: "session/hello", body: "x" }), "MALFORMED");
    bad(JSON.stringify({ v: 3, type: "session/hello", body: [] }), "MALFORMED");
  });

  it("refuses a seq or rid of the wrong shape", () => {
    bad(JSON.stringify({ v: 3, type: "op/apply", body: {}, seq: "1" }), "MALFORMED");
    bad(JSON.stringify({ v: 3, type: "op/apply", body: {}, seq: -1 }), "MALFORMED");
    bad(JSON.stringify({ v: 3, type: "op/apply", body: {}, seq: 1.5 }), "MALFORMED");
    bad(JSON.stringify({ v: 3, type: "op/accept", body: {}, rid: 7 }), "MALFORMED");
    bad(JSON.stringify({ v: 3, type: "op/accept", body: {}, rid: "a b" }), "MALFORMED");
  });

  it("never lets a __proto__ key through as an object key", () => {
    // JSON.parse puts a literal "__proto__" key on the object rather than
    // touching the prototype, but anything that later spreads or assigns it
    // can. The decoded envelope must not carry one at all.
    const d = decodeFrame('{"v":3,"type":"session/hello","body":{"__proto__":{"polluted":true}}}');
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.code).toBe("MALFORMED");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("refuses a frame nested deep enough to be an attack rather than a message", () => {
    let nested = "{}";
    for (let i = 0; i < 200; i++) nested = `{"body":${nested}}`;
    const d = decodeFrame(`{"v":3,"type":"session/hello","body":${nested}}`);
    expect(d.ok).toBe(false);
  });
});

describe("encoding (§8)", () => {
  it("produces JSON text frames", () => {
    const frame = encodeFrame({ v: PROTOCOL_VERSION, type: "presence/chat", body: { member: "m1", text: "hi" } });
    expect(typeof frame).toBe("string");
    expect(JSON.parse(frame)).toEqual({ v: 3, type: "presence/chat", body: { member: "m1", text: "hi" } });
  });

  it("omits seq and rid rather than sending them null", () => {
    const frame = encodeFrame({ v: PROTOCOL_VERSION, type: "session/hello", body: {} });
    expect(frame).not.toContain("seq");
    expect(frame).not.toContain("rid");
  });

  it("refuses to encode a message the grammar does not have", () => {
    // A typo in the engine must not become a frame on the wire.
    expect(() => encodeFrame({ v: PROTOCOL_VERSION, type: "session/goodbye" as never, body: {} })).toThrow();
  });

  it("refuses to encode a frame over the cap", () => {
    expect(() =>
      encodeFrame({ v: PROTOCOL_VERSION, type: "presence/chat", body: { text: "x".repeat(MAX_FRAME_BYTES) } }),
    ).toThrow(/PAYLOAD_TOO_LARGE/);
  });
});
