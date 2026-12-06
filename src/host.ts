// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The host-adapter contract — the typed seam, and the deployment artifact.
 *
 * The engine is sans-I/O: it owns no sockets, no timers it did not have
 * injected, and no storage. Everything platform-aware lives on the far side
 * of this file. Design §2 puts it plainly: "Everything below is a pure module
 * with an explicit seam; the host adapter is the only platform-aware code."
 *
 * This is deliberately small, because it is what four different hosts must
 * each implement in a few hundred lines (§2's per-mode table):
 *
 * | mode | channel plumbing the host owns | StateStore |
 * |---|---|---|
 * | solo | none — the engine is not instantiated; absence is a defined state | — |
 * | peer-authority | WebRTC data channels, both classes; relaying the signal family | in-memory |
 * | endpoint | the platform's WebSocket connection model; fan-out | the §3.2 contract |
 * | instance | a plain WebSocket server | in-memory + optional |
 *
 * The engine is ONE artifact for all of them. A mode is a host adapter plus a
 * deployment choice, never a build flavour (C5).
 */

import type { Effect } from "./effects.js";

/**
 * §3.2 verbatim: "The smallest storage contract that carries sessions and
 * leases across serverless platforms' storage models."
 *
 * Keyspaces the design names: `session/<id>` (session record incl. roster and
 * join_seq counter), `lease/<session>/<path>` (TTL = lease expiry), and
 * `resume/<token>`. Everything small, TTL-bounded, and reconstructible from
 * clients re-attaching — C4's no-required-retention holds, and the worst case
 * of losing the lot is a session re-formed by its participants.
 */
export interface StateStore {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, value: Uint8Array, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  /** "the one primitive leases need" (§3.2). */
  cas(
    key: string,
    expect: Uint8Array | null,
    value: Uint8Array,
    ttlSeconds?: number,
  ): Promise<boolean>;
}

/**
 * The two impure things the engine needs and refuses to reach for itself.
 *
 * Both are here rather than imported because `src/` may not touch `Date.now`
 * or `Math.random` — a test bans those imports mechanically, and the reason
 * is determinism: "the same injected event sequence yields
 * byte-identical effect traces across two runs", which an ambient clock or an
 * ambient PRNG breaks on the first call.
 */
export interface HostCapabilities {
  /** Milliseconds, on whatever clock the host runs. Monotonicity is the host's business. */
  now(): number;
  /**
   * A value unique without coordination. §9 states the requirement over `wid`
   * and binds `tiebreak` to it by reference: unique, NOT secret, and it MUST
   * NOT be derived from anything two same-epoch forks compute alike — a bare
   * counter is the named failure, since two forks both mint `41`. A random
   * per-instance nonce plus a counter conforms.
   */
  nonce(): string;
}

/**
 * What the host learned by checking a credential, and nothing more.
 *
 * §4 puts the seam here and not in the engine for a reason worth keeping in
 * view: "Only the host can know it, since only the host knows what the
 * credential is; the engine reads the bit and never the credential." The
 * engine has no opinion about credential formats, and `UNAUTHENTICATED` and
 * `FORBIDDEN` are the only outcomes the protocol ever sees.
 *
 * `individuates` is the load-bearing half. It answers "can this deployment
 * tell its attachers apart?", and a great deal turns on it: where a
 * credential does NOT individuate — a world document naming one public
 * capability, so every bearer verifies to the same principal — a hello's
 * `member` claim is IGNORED rather than honoured, because believing it would
 * let any bearer evict any other (§6).
 */
export interface VerifiedPrincipal {
  readonly principal: string;
  readonly individuates: boolean;
}

/**
 * What a host is, from the engine's side: somewhere to put effects, the two
 * capabilities above, and the one question only it can answer.
 *
 * Note what is NOT here. There is no `receive`, no `onMessage`, no socket and
 * no channel object. Events flow the other way — the host calls the engine's
 * `deliver` with what arrived — so this interface stays a pure out-edge and
 * the engine never holds a reference to anything that can block.
 *
 * Two further seams the design names are deliberately absent until the module
 * that calls them exists, and they are listed here so the omission is a
 * decision rather than an oversight:
 *
 * - **the authorizer** — §2: the op-pipeline "consults `lease-table` and the
 *   authorizer seam before ordering", which §4 binds to the co-resident
 *   runtime's `can(principal, op, path)`. It arrives with the op pipeline.
 * - **the durable-state seam** — §2: the checkpointer "delegates persistence
 *   to the co-resident runtime or the host". It arrives with the checkpointer.
 *
 * The `storeOp` effect is the exception to that rule and says why in its own
 * comment: an effect is something every host must be ready to PERFORM, so
 * adding one later breaks hosts that are already written, while adding a
 * method the engine starts calling does not.
 */
export interface HostAdapter {
  readonly capabilities: HostCapabilities;
  /** Perform one effect. The engine never inspects the result. */
  perform(effect: Effect): void;
  /**
   * §4's seam: `verifyPrincipal(credential) → { principal, individuates } | null`.
   * `null` is "absent or unverifiable", which the engine answers
   * `session/deny { code: UNAUTHENTICATED }`.
   *
   * Synchronous on purpose. The engine is a pure `events in → effects out`
   * function (§2), and an awaited verification inside it would make an
   * attach's effects depend on when a promise settled — which is exactly the
   * byte-identical-trace property enumerated test 2 pins. A host whose
   * verification is genuinely async does it BEFORE calling `deliver`, which
   * is also where §7 puts the attach rate bucket: "the host's attach path,
   * below the engine, which has the only transport identity to key on".
   */
  verifyPrincipal(credential: unknown): VerifiedPrincipal | null;
  /**
   * Endpoint mode binds this; peer-authority and instance are in-memory and
   * leave it undefined (§2's table). Optional rather than a required stub so
   * a tab host does not carry a store it never calls.
   */
  readonly store?: StateStore;
}
