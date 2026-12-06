// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The lease family on the wire — §9's six messages over §5's one table.
 *
 * This is the translation layer between the wire and the table: requests
 * in, grants and denials out, and the sweep that announces a lapse without
 * ever being the thing that enforces one.
 *
 * Three shapes in §9's table are easy to read past, and each changes the code:
 *
 * - **`refresh` and `release` address a TOKEN, not a path.** The token
 *   "identifies this grant across refreshes; stable until release", so a
 *   client that re-took a path cannot refresh someone else's grant by naming
 *   it, and a stale token cannot reach a newer lease on the same path.
 * - **`release` carries no `rid` and gets no reply.** Releasing is not a
 *   request. §9 notes the same shape from the other end: a release against a
 *   demoted authority "needs none — releasing a lease on a demoted authority
 *   is a no-op against state that lapsed with the epoch".
 * - **`lease/lapsed` carries only `{ path }`.** No holder, no token. §10.3
 *   calls it a "sweep notice — the lazy check in authorization is what is
 *   authoritative", and §5 says plainly that "correctness never depends on
 *   the sweep".
 *
 * **Where the closed error set runs out, and what this does about it.** §9's
 * codes are a closed set, and three real refusals here have no code in it: a
 * refresh whose grant has lapsed with the path now free, a holder past the
 * per-holder cap, and a ttl outside §7's bounds.
 *
 * - A **ttl out of bounds** is refused as `INVALID_MESSAGE` on `error/notice`,
 *   because §7 puts the bounds in its validation chapter and refuses them
 *   "before anything stateful runs" — the same treatment every other shape
 *   violation gets.
 * - The other two answer `lease/deny` with **`CONFLICT`**. Every alternative
 *   asserts something false: `FORBIDDEN` says the principal lacks the grant,
 *   `READ_ONLY` that the session takes no writes, `NOT_AUTHORITY` that someone
 *   else should be asked, and `LEASE_HELD` that the path is occupied — which
 *   in both cases it is not, and which would stop a client re-taking a path
 *   that is free. `CONFLICT` says the state asked for is not the state that
 *   exists, and asserts nothing further.
 *
 * The error table wants a `LEASE_LAPSED` and a `LEASE_CAP`.
 * Until it has them this is the least-wrong answer, not the right one.
 *
 * Sans-I/O: the clock is injected, the table is injected, and everything
 * leaves as an effect.
 */

import { PROTOCOL_VERSION, isValidIdentifier, type Envelope, type MessageType } from "./codec.js";
import { publish, send, type Effect } from "./effects.js";
import type { LeaseTable } from "./leaseTable.js";

/** The same object-path grammar §5's table applies (see `isObjectPath` in leaseTable.ts). */
const MAX_PATH_SEGMENTS = 16;
const MAX_PATH_LENGTH = 512;

function isObjectPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH) return false;
  const segments = value.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) return false;
  for (const segment of segments) {
    if (!isValidIdentifier(segment)) return false;
    if (segment === "." || segment === "..") return false;
  }
  return true;
}

export interface LeaseHandler {
  take(member: number, body: Record<string, unknown>): Effect[];
  refresh(member: number, body: Record<string, unknown>): Effect[];
  /** No reply, ever. §9 gives the message no response of any kind. */
  release(member: number, body: Record<string, unknown>): Effect[];
  /** One `lease/lapsed` per newly expired path. A notice, not the enforcement. */
  sweep(): Effect[];
}

const frame = (type: MessageType, body: Record<string, unknown>): Envelope => ({
  v: PROTOCOL_VERSION,
  type,
  body,
});

export function createLeaseHandler(options: {
  leases: LeaseTable;
  now: () => number;
  /** A CONVERTED session (§5) grants nothing while this authority holds it. */
  readOnly?: boolean;
}): LeaseHandler {
  const { leases } = options;

  const malformed = (member: number, detail: string): Effect[] => [
    send(String(member), frame("error/notice", { code: "INVALID_MESSAGE", detail })),
  ];

  const deny = (member: number, rid: string, code: string, extra?: Record<string, unknown>): Effect[] => [
    send(String(member), frame("lease/deny", { rid, code, ...(extra ?? {}) })),
  ];

  const grant = (member: number, rid: string, lease: { path: string; token: string; expiresAt: number }): Effect[] => [
    send(
      String(member),
      frame("lease/grant", { rid, path: lease.path, token: lease.token, expires_at: lease.expiresAt }),
    ),
  ];

  return {
    take(member, body) {
      const rid = body?.["rid"];
      const path = body?.["path"];
      if (typeof rid !== "string" || !isValidIdentifier(rid)) return malformed(member, "rid is not an identifier");
      if (!isObjectPath(path)) return malformed(member, "path is not an object path");
      // The ttl is NOT validated here. §7's bounds live on the table, which
      // owns them and is written for untrusted input; a copy of the rule in
      // this module would be a second place to change it and a first place to
      // forget. A mutation proved the copy was dead: removing it failed
      // nothing, because the table was already refusing every bad value.
      // Checked before the table is touched: a converted session grants
      // nothing, and §9's READ_ONLY row names the failure this prevents —
      // "a lease holder re-taking forever".
      if (options.readOnly === true) return deny(member, rid, "READ_ONLY");

      const holder = String(member);
      const requestedTtl = body["ttl"];
      const result =
        requestedTtl === undefined
          ? leases.take({ path, holder })
          : leases.take({ path, holder, ttlMs: requestedTtl as number });
      if (result.ok) return grant(member, rid, result.lease);

      if (result.code === "LEASE_HELD") {
        // "body names holder and expiry" (§9). The expiry comes from the
        // record rather than from a second probe of the table.
        const held = leases.leaseOf(path);
        return deny(member, rid, "LEASE_HELD", {
          holder: result.heldBy ?? held?.holder,
          ...(held === undefined ? {} : { expires_at: held.expiresAt }),
        });
      }
      if (result.code === "LEASE_CAP") return deny(member, rid, "CONFLICT");
      // Everything else the table refuses is a bounds or grammar violation —
      // `BAD_TTL` against §7's 30 s default and 300 s maximum, `BAD_PATH` or
      // `BAD_HOLDER` against its identifier rule — and §7 refuses those
      // "before anything stateful runs", which is `INVALID_MESSAGE`.
      const why =
        result.code === "BAD_TTL"
          ? "ttl is outside the documented bounds"
          : result.code === "BAD_PATH"
            ? "path is not an object path"
            : "holder is not an identifier";
      return malformed(member, why);
    },

    refresh(member, body) {
      const rid = body?.["rid"];
      const token = body?.["token"];
      if (typeof rid !== "string" || !isValidIdentifier(rid)) return malformed(member, "rid is not an identifier");
      if (typeof token !== "string" || token.length === 0) return malformed(member, "token is missing");

      if (options.readOnly === true) return deny(member, rid, "READ_ONLY");

      const lease = leases.leaseByToken(token);
      if (lease === undefined) {
        // The grant is gone. §9 requires an answer either way "so a holder
        // always learns its standing", and the most useful thing to say is
        // who has the path NOW — which is knowable only if the token still
        // names a path this module can look up. It does not, so the answer is
        // scoped to what is true: this grant no longer exists.
        return deny(member, rid, "CONFLICT");
      }
      if (lease.holder !== String(member)) {
        // Someone else's live grant. Naming the holder is exactly true and is
        // what §9's LEASE_HELD body is for.
        return deny(member, rid, "LEASE_HELD", { holder: lease.holder, expires_at: lease.expiresAt });
      }

      // "`refresh` extends to now + ttl" (§7) — an absolute reset from the
      // clock sample, never an addition to whatever was left.
      const renewed = leases.refresh({ path: lease.path, holder: lease.holder });
      if (!renewed.ok) return deny(member, rid, "CONFLICT");
      return grant(member, rid, renewed.lease);
    },

    release(member, body) {
      // No rid, no reply, and no refusal: §9 gives this message no response
      // of any kind, so a refusal would have nowhere to go. The table is what
      // protects the holder — a token that is not this member's releases
      // nothing.
      const token = body?.["token"];
      if (typeof token !== "string") return [];
      const lease = leases.leaseByToken(token);
      if (lease === undefined || lease.holder !== String(member)) return [];
      leases.release({ path: lease.path, holder: lease.holder });
      return [];
    },

    sweep() {
      // Each lapse reported exactly once, because the table deletes as it
      // reports. The body is the path and nothing else.
      return leases.sweep().map((lease) => publish(frame("lease/lapsed", { path: lease.path })));
    },
  };
}
