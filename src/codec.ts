// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The codec — the only module in the engine that sees bytes.
 *
 * Design §2 gives it one job and one ordering guarantee: "envelope
 * encode/decode + size/shape validation … rejects before anything stateful
 * runs". Everything below this line in the engine may assume it is looking
 * at a well-formed message of a known type, so every refusal the design
 * describes has to happen here.
 *
 * What it refuses, and where each rule comes from:
 *
 * - **§8, the envelope.** `{ v, type, body }`, plus `seq` on
 *   authority-ordered messages and `rid` on request/response pairs. `v` is
 *   an integer because negotiation happens once at hello, not per message.
 *   2.0's per-message ids and timestamps are gone: an ordered reliable
 *   channel makes them dead weight, and an op's identity IS its `seq`.
 * - **§9, the vocabulary.** 31 messages in 10 families, zero entity verbs —
 *   the entity vocabulary belongs to the co-resident runtime's payload.
 *   `engine-manifest.json` beside this file is the machine-readable copy,
 *   and a cross-check test fails on any divergence from the design document
 *   in either direction.
 * - **§7, the bounds.** One frame ≤ 64 KiB, and the identifier grammar:
 *   1–128 characters of `[A-Za-z0-9._:-]`, with `__proto__`, `constructor`
 *   and `prototype` refused case-insensitively.
 *
 * Sans-I/O: no imports at all. The host hands this module a decoded text
 * frame and takes a text frame back.
 */

/** §8 — negotiated once at hello, so it rides as a plain integer. */
export const PROTOCOL_VERSION = 3;

/** §7 — one frame, in BYTES. There is no chunking in the core. */
export const MAX_FRAME_BYTES = 64 * 1024;

/**
 * §9's grammar. Kept as a flat frozen list because it is exactly what
 * `engine-manifest.json` carries and what the cross-check compares against
 * the design document; a nested shape would need flattening at the one place
 * it is read.
 */
export const MESSAGES = [
  "authority/claim",
  "authority/handoff",
  "checkpoint/accept",
  "checkpoint/propose",
  "checkpoint/reject",
  "error/notice",
  "lease/deny",
  "lease/grant",
  "lease/lapsed",
  "lease/refresh",
  "lease/release",
  "lease/take",
  "op/accept",
  "op/apply",
  "op/reject",
  "op/submit",
  "presence/chat",
  "presence/join",
  "presence/leave",
  "presence/present",
  "rendezvous/hold",
  "rendezvous/join",
  "rendezvous/leave",
  "rendezvous/ping",
  "rendezvous/pong",
  "session/bye",
  "session/deny",
  "session/hello",
  "session/welcome",
  "signal/answer",
  "signal/candidate",
  "signal/offer",
  "snapshot/data",
  "snapshot/reject",
  "snapshot/request",
  "state/cursor",
  "state/transform",
] as const;

export type MessageType = (typeof MESSAGES)[number];

const MESSAGE_SET: ReadonlySet<string> = new Set<string>(MESSAGES);

export interface Envelope {
  v: number;
  type: MessageType;
  body: Record<string, unknown>;
  /** Present on authority-ordered messages (§8). */
  seq?: number;
  /** Present on request/response pairs (§8). */
  rid?: string;
}

/**
 * Why the failure is a code rather than a thrown error: a bad frame is an
 * ordinary event on a hostile-capable transport, not an exception. The
 * caller decides whether it answers with `error/notice`, drops, or detaches.
 */
export type DecodeFailure =
  | "MALFORMED"
  | "UNKNOWN_TYPE"
  | "VERSION_MISMATCH"
  | "PAYLOAD_TOO_LARGE";

export type DecodeResult =
  | { ok: true; envelope: Envelope }
  | { ok: false; code: DecodeFailure; detail?: string };

/** §7's identifier grammar, as a character-class test. */
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The three names §7 calls out. Compared case-insensitively and against the
 * whole identifier, because the attack is an identifier that IS one of them,
 * not one that contains one.
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** How deep a legitimate message body nests. Past this it is an attack. */
const MAX_DEPTH = 32;

export function isMessageType(value: unknown): value is MessageType {
  return typeof value === "string" && MESSAGE_SET.has(value);
}

export function isValidIdentifier(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (!IDENTIFIER.test(value)) return false;
  return !RESERVED_NAMES.has(value.toLowerCase());
}

/**
 * Byte length of a string as UTF-8, without `Buffer` or `TextEncoder` —
 * the first is Node-only and the second is a platform global, and this
 * module imports nothing (§2, sans-I/O).
 *
 * The cap is in bytes rather than characters deliberately: 20 000 emoji
 * measure 40 000 by `length` and 80 000 as UTF-8, so a character count
 * would let a frame twice the cap through.
 */
export function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4; // a surrogate pair is one code point
        i++;
        continue;
      }
      bytes += 3; // a lone surrogate still encodes as three
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Reject any object carrying a literal `__proto__`, `constructor` or
 * `prototype` key, at any depth, and anything nested past `MAX_DEPTH`.
 *
 * `JSON.parse` puts `__proto__` on the object as an ordinary own key rather
 * than touching the prototype, so nothing is polluted by parsing alone — but
 * anything downstream that spreads, assigns or merges the body can be. The
 * engine refuses to carry one at all rather than relying on every later
 * consumer being careful.
 */
function rejectHostileShape(value: unknown, depth: number): string | null {
  if (depth > MAX_DEPTH) return "nested too deep";
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const bad = rejectHostileShape(item, depth + 1);
      if (bad) return bad;
    }
    return null;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (RESERVED_NAMES.has(key.toLowerCase())) return `reserved key: ${key}`;
    const bad = rejectHostileShape((value as Record<string, unknown>)[key], depth + 1);
    if (bad) return bad;
  }
  return null;
}

export function decodeFrame(frame: string): DecodeResult {
  if (typeof frame !== "string") return { ok: false, code: "MALFORMED", detail: "not a string" };
  // Size first: a 10 MB frame must not be parsed in order to be refused.
  if (utf8ByteLength(frame) > MAX_FRAME_BYTES) {
    return { ok: false, code: "PAYLOAD_TOO_LARGE", detail: `over ${MAX_FRAME_BYTES} bytes` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return { ok: false, code: "MALFORMED", detail: "not JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "MALFORMED", detail: "not an envelope object" };
  }
  const raw = parsed as Record<string, unknown>;

  // Type before version: an unknown type is unknown whatever it claims to
  // speak, and saying VERSION_MISMATCH for it would send a client to the
  // version-negotiation path over a typo.
  if (!isMessageType(raw["type"])) {
    return { ok: false, code: "UNKNOWN_TYPE", detail: String(raw["type"]) };
  }
  if (raw["v"] !== PROTOCOL_VERSION) {
    return { ok: false, code: "VERSION_MISMATCH", detail: String(raw["v"]) };
  }

  const body = raw["body"];
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, code: "MALFORMED", detail: "body is not an object" };
  }

  const seq = raw["seq"];
  if (seq !== undefined && (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0)) {
    return { ok: false, code: "MALFORMED", detail: "seq is not a non-negative integer" };
  }
  const rid = raw["rid"];
  if (rid !== undefined && !isValidIdentifier(rid)) {
    return { ok: false, code: "MALFORMED", detail: "rid is not an identifier" };
  }

  const hostile = rejectHostileShape(body, 0);
  if (hostile) return { ok: false, code: "MALFORMED", detail: hostile };

  const envelope: Envelope = {
    v: PROTOCOL_VERSION,
    type: raw["type"],
    body: body as Record<string, unknown>,
  };
  if (seq !== undefined) envelope.seq = seq as number;
  if (rid !== undefined) envelope.rid = rid as string;
  return { ok: true, envelope };
}

/**
 * Encoding refuses the same things decoding does. A typo inside the engine
 * must not become a frame on the wire, and an oversized frame must fail
 * where it was built rather than at the far end.
 */
export function encodeFrame(envelope: Envelope): string {
  if (!isMessageType(envelope.type)) {
    throw new Error(`UNKNOWN_TYPE: ${String(envelope.type)}`);
  }
  const out: Record<string, unknown> = {
    v: PROTOCOL_VERSION,
    type: envelope.type,
    body: envelope.body ?? {},
  };
  if (envelope.seq !== undefined) out["seq"] = envelope.seq;
  if (envelope.rid !== undefined) out["rid"] = envelope.rid;

  const frame = JSON.stringify(out);
  if (utf8ByteLength(frame) > MAX_FRAME_BYTES) {
    throw new Error(`PAYLOAD_TOO_LARGE: ${envelope.type} is over ${MAX_FRAME_BYTES} bytes`);
  }
  return frame;
}
