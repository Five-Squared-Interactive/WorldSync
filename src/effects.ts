// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The out-edge: the engine's `effects` module.
 *
 * "the out-edge: send(frame, to), publish(broadcast), setTimer, storeOp —
 * everything the host must perform."
 *
 * Every module in the engine returns effects and performs none of them. That
 * is what sans-I/O buys, and it buys two specific things here rather than
 * architectural tidiness:
 *
 * - **The trace is the test.** Enumerated test 2 is "the same injected event
 *   sequence yields byte-identical effect traces across two runs". An effect
 *   that were a closure, a promise or a socket write would not be comparable;
 *   a plain data record is.
 * - **One artifact, four modes** (C5). A tab, an edge function and a
 *   long-lived process differ in how they PERFORM a send, never in when one
 *   is owed. Keeping the decision here and the performance there is what lets
 *   one engine serve all of them with no build flavour.
 *
 * There are four kinds and deliberately no fifth. Widening this set changes
 * what every host must implement — the host adapter is the deployment
 * artifact S4's templates are written against — so it is a contract change,
 * not an internal detail, and a test pins the set.
 */

import type { Envelope } from "./codec.js";

/** The closed set. Pinned by a test; see the note above on why. */
export const EFFECT_KINDS = ["send", "publish", "setTimer", "storeOp"] as const;

export type EffectKind = (typeof EFFECT_KINDS)[number];

/**
 * One frame to one ATTACHMENT.
 *
 * `to` is the host's identity for one transport, opaque to the engine — not a
 * member id and not a principal. §9 settles it on the one case that cannot
 * work any other way: `session/bye { reason: "superseded" }` is "sent ON the
 * evicted attachment's own connection, which is what identifies it — it names
 * no member or `gen` because it needs none".
 *
 * Two more cases make the same point. A `session/deny` is owed to a client
 * that has no member id yet, because being denied is precisely not being
 * given one. And during an eviction one member briefly has two attachments,
 * so a member id would be ambiguous exactly when the difference matters.
 *
 * The engine keeps the map between the two (§2's "attached principals …
 * liveness bookkeeping") and hands the host back the only name the host can
 * actually write to.
 */
export interface SendEffect {
  readonly kind: "send";
  readonly to: string;
  readonly frame: Envelope;
}

/**
 * One frame to every attached member.
 *
 * Separate from `send` rather than a `to?: string` on one effect, because the
 * difference is the kind of mistake that does not announce itself: a host
 * that forgot to check an optional field would broadcast a `session/welcome`
 * carrying one member's `resume` token to the whole roster. Two shapes make
 * that a type error instead of an incident.
 *
 * The design's broadcasts really do include the subject — §10.1 notes
 * `presence/join` is "broadcast to all, including the joiner".
 */
export interface PublishEffect {
  readonly kind: "publish";
  readonly frame: Envelope;
}

/**
 * Ask the host to call back at an absolute time on the injected clock.
 *
 * By NAME, not by callback. A closure would put engine code on the host's
 * stack at a moment the engine did not choose, and would make the effect
 * incomparable between two runs — both of which defeat the determinism this
 * module exists to preserve. The host fires a timer event back through the
 * engine's `deliver`, like any other event.
 *
 * Absolute rather than a delay, so a host that fires late does not silently
 * move the deadline: the engine decided WHEN, and a late host owes a late
 * call, never a rescheduled one. The lease table reads expiry on every access
 * for the same reason, which is what makes a late sweep a late broadcast
 * rather than a double grant.
 */
export interface SetTimerEffect {
  readonly kind: "setTimer";
  readonly name: string;
  readonly atMs: number;
}

/**
 * A record the host must durably store before the op is published.
 *
 * **Nothing emits this yet.** The op pipeline is the next slice, and §9 is
 * explicit that "persist strictly precedes publish". It is declared now
 * because the host-adapter contract is the artifact S4's deploy templates
 * implement, and an effect is something every host must be ready to PERFORM —
 * so adding a fourth kind later breaks hosts already written against three,
 * while adding a method the engine starts CALLING does not. Recorded in the
 * PR as a decision taken by default.
 *
 * `record` is deliberately not narrowed here. Its fields belong to `op/apply`
 * (§9: `{ epoch, seq, path, intent, wid }`) and the op pipeline owns that
 * shape; declaring it twice is the drift §9's own shape-identity rule exists
 * to stop. `seq` is required because it is the op's identity — §8: "identity
 * of an op IS its `seq`".
 */
export interface StoreOpEffect {
  readonly kind: "storeOp";
  readonly record: { readonly seq: number; readonly [field: string]: unknown };
}

export type Effect = SendEffect | PublishEffect | SetTimerEffect | StoreOpEffect;

export function send(to: string, frame: Envelope): SendEffect {
  return { kind: "send", to, frame };
}

export function publish(frame: Envelope): PublishEffect {
  return { kind: "publish", frame };
}

export function setTimer(name: string, atMs: number): SetTimerEffect {
  return { kind: "setTimer", name, atMs };
}

export function storeOp(record: { seq: number; [field: string]: unknown }): StoreOpEffect {
  return { kind: "storeOp", record };
}

const KIND_SET: ReadonlySet<string> = new Set<string>(EFFECT_KINDS);

/**
 * Whether a value is an effect this engine produced.
 *
 * A host receives these from exactly one place and does not need to guard
 * them, so this exists for the seam's other consumers: a recorder, a test
 * harness, or a router multiplexing several engines wants to assert it is
 * looking at an effect rather than at whatever a mistake produced. It checks
 * the fields each kind requires and not only the discriminant, because
 * `{ kind: "send" }` with no frame is the shape a half-built effect actually
 * has — and a guard that waved that through would report the bug as a host
 * fault at performance time instead of at its source.
 */
export function isEffect(value: unknown): value is Effect {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const kind = candidate["kind"];
  if (typeof kind !== "string" || !KIND_SET.has(kind)) return false;
  switch (kind) {
    case "send":
      return typeof candidate["to"] === "string" && isFrame(candidate["frame"]);
    case "publish":
      return isFrame(candidate["frame"]);
    case "setTimer":
      return typeof candidate["name"] === "string" && typeof candidate["atMs"] === "number";
    case "storeOp": {
      const record = candidate["record"];
      if (record === null || typeof record !== "object") return false;
      return typeof (record as Record<string, unknown>)["seq"] === "number";
    }
    default:
      return false;
  }
}

function isFrame(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  return typeof frame["type"] === "string" && typeof frame["v"] === "number";
}
