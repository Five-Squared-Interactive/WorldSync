// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The negotiator: version and channel negotiation at attach, producing the
 * session's capability record (state channel present, or the degraded
 * tick).
 *
 * It runs once per attachment and never again. §6: "Negotiation is one round
 * — hello names the client's version; there is no multi-round dance." So a
 * mismatch is a refusal that names what the authority speaks, never a
 * counter-offer, and nothing downstream may re-open the question.
 *
 * **C3 is the rule that shapes this module.** Tier 1 states it: "the optional
 * unreliable channel is negotiated at session start; absence degrades tick
 * rate, never errors." An ops-only client is not a degraded client to be
 * pitied at the door — it is the design's DEFAULT binding (§2.1: "WebSocket …
 * ops channel only, reliable-only degradation per C3"), and refusing it would
 * lock the most common transport in the design out of every session.
 *
 * **What this module deliberately does not decide: the cadence.** No document
 * gives a tick number for either state, and neither `session/hello` nor
 * `session/welcome` has a field to carry one — both spell it `channels`, a
 * list of strings, and the grammar gate fails a change that adds a field to
 * either body. So "degraded tick" is spelled `stateChannel: false`, and how
 * fast a host clocks its frames belongs to whoever owns a clock. Inventing a
 * number here would mint a normative constant the protocol never agreed, and
 * the next host to trust it would be trusting this file rather than the spec.
 */

import { PROTOCOL_VERSION } from "./codec.js";

/** The channel classes §4.3 defines. Ops is required; state is optional. */
export type Channel = "ops" | "state";

/**
 * The session's capability record: what was agreed, once.
 *
 * Frozen, because negotiation happening once is a property a later module
 * could otherwise quietly break — and a session whose shape changed with
 * nothing on the wire saying so would leave clients computing different
 * state from the same events, which is the one thing the deterministic relay
 * may not permit.
 */
export interface Capabilities {
  readonly channels: readonly Channel[];
  /** Present, or the C3 degradation. There is no third state. */
  readonly stateChannel: boolean;
}

/**
 * Why a refusal is one of two codes and not one.
 *
 * `UNSUPPORTED_VERSION` is a `session/deny` — a first-class degradation with
 * a defined client behaviour ("load frozen, say why"), and its body carries
 * the versions the authority speaks.
 *
 * `INVALID_MESSAGE` is not a deny at all. `session/deny`'s code set is closed
 * (§9) and contains nothing meaning "your channel list is malformed", while
 * `INVALID_MESSAGE` is defined as exactly that — "grammar/shape violation;
 * never fatal to the session" — and rides `error/notice`. The caller is what
 * turns this into a frame, which is why the distinction lives in the code and
 * not in a message name here.
 */
export type NegotiationFailure = "UNSUPPORTED_VERSION" | "INVALID_MESSAGE";

export type Negotiation =
  | { readonly ok: true; readonly capabilities: Capabilities }
  | { readonly ok: false; readonly code: "UNSUPPORTED_VERSION"; readonly versions: readonly number[] }
  | { readonly ok: false; readonly code: "INVALID_MESSAGE"; readonly detail: string };

/** What this authority speaks. One entry today; the shape allows more. */
const SPOKEN: readonly number[] = Object.freeze([PROTOCOL_VERSION]);

/**
 * Canonical order, so two clients that wrote their lists differently get
 * records that compare equal and a welcome's echoed `channels` means the same
 * thing to everyone reading it.
 */
const CANONICAL: readonly Channel[] = ["ops", "state"];

/**
 * Negotiate one hello.
 *
 * The body arrives unchecked: the codec guarantees a well-formed ENVELOPE,
 * not a well-formed body, so `v` and `channels` here are a stranger's claims
 * and every branch below treats them that way.
 */
export function negotiate(hello: { v: unknown; channels: unknown }): Negotiation {
  // Version first, per §10.1's alt ladder. It matters: a client from another
  // protocol generation will also have a channel list this engine does not
  // recognise, and telling it the channels are wrong sends it to fix the
  // wrong thing.
  if (typeof hello.v !== "number" || !Number.isInteger(hello.v) || !SPOKEN.includes(hello.v)) {
    return { ok: false, code: "UNSUPPORTED_VERSION", versions: SPOKEN };
  }

  const requested = new Set<string>();
  if (Array.isArray(hello.channels)) {
    for (const entry of hello.channels as readonly unknown[]) {
      // Unknown or ill-typed entries are ignored rather than fatal —
      // Principle 7 applied to the channel list, so a future binding naming a
      // third class does not lock this engine's clients out of a session.
      if (typeof entry === "string") requested.add(entry);
    }
  }

  if (!requested.has("ops")) {
    // §9 writes the field as `channels: ["ops","state"?]`. "ops" is not
    // optional there, and every family in the grammar except `state/*` rides
    // it — a client without it cannot be welcomed, submit, take a lease or
    // leave. There is nothing to degrade TO, so this is a shape violation and
    // not a degradation.
    return { ok: false, code: "INVALID_MESSAGE", detail: "channels must include \"ops\"" };
  }

  const channels = Object.freeze(CANONICAL.filter((c) => requested.has(c)));
  return {
    ok: true,
    capabilities: Object.freeze({ channels, stateChannel: requested.has("state") }),
  };
}
