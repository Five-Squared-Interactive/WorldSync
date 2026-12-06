// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The op pipeline —§2's "validate → order → apply-intent → broadcast".
 *
 * "assigns `seq`; the deterministic relay; consults `lease-table` and the
 * authorizer seam before ordering."
 *
 * **The validation order is frozen, and its SHAPE is the point.** §7:
 * "decode/size → **rate** → version → principal → grammar → grant → lease →
 * order. Cheapest first, stateful last; a malformed frame never touches state
 * (`INVALID_MESSAGE`)." Rate is second because "the ops bucket is
 * member-keyed and the member is the ATTACHMENT: known the moment the frame
 * arrives, before anything is parsed beyond its size". Decode and size
 * happened in the codec, and the version was settled once at hello, so this
 * module begins at rate and runs to order.
 *
 * Getting the order wrong is not a style question. Asking the grant table
 * before charging the bucket lets a flooding member drive the authorizer;
 * answering `LEASE_HELD` before `FORBIDDEN` tells a party with no entitlement
 * to write which of its neighbours is editing what.
 *
 * **Two structural claims this module exists to keep.**
 *
 * §5: "**No path exists where a write succeeds against a live foreign
 * lease**, structurally: the op-pipeline is the only entrance to persistence,
 * and it consults the one table." Expiry is evaluated inside authorization,
 * from ONE clock sample per operation — "a lease is either live (foreign
 * holder → `LEASE_HELD`; own holder → proceed) or lapsed (proceed)" — and the
 * host's sweep exists to broadcast `lease/lapsed`, never to enforce. The lazy
 * check is authoritative, because a table that only expired on sweep would
 * hand one path to two holders whenever the host's timer ran late.
 *
 * §9: **persist strictly precedes publish.** `storeOp` is therefore the first
 * effect, and the `wid` the accept carries already exists by then, because it
 * is "MINTED BY WHOEVER COMMITS THE WRITE … at persist".
 *
 * Sans-I/O: the clock, the nonce, the grant table, the path state and the
 * floor all arrive through seams. This module reads nothing and writes
 * nothing; it returns effects.
 */

import { PROTOCOL_VERSION, isValidIdentifier, type Envelope, type MessageType } from "./codec.js";
import { publish, send, storeOp, type Effect } from "./effects.js";
import type { HostAdapter } from "./host.js";
import type { LeaseTable } from "./leaseTable.js";
import { evaluatePrecondition, preconditionShape } from "./preconditions.js";
import type { RuntimeSeam } from "./runtime.js";

/**
 * §7's ops bucket: "proposed 120 ops burst, 30 ops/s refill … `RATE_LIMITED`
 * names the retry horizon", keyed **per MEMBER**.
 *
 * Per member and not per principal, because §7 rejected that key by name:
 * "under a world-document-named public capability every bearer verifies to
 * one principal, so all participants share one bucket and a single peer at
 * full rate starves every honest one with `RATE_LIMITED`". The member id is
 * unique exactly where the principal is not.
 */
export const OPS_BURST = 120;
export const OPS_REFILL_PER_SECOND = 30;

/** The same object path grammar the lease table applies (§7; see `isObjectPath` in leaseTable.ts). */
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

export interface OpPipelineOptions {
  readonly epoch: number;
  /** Where this authority's counter continues from. `seq` never resets (§6). */
  readonly worldSeq: number;
  readonly host: Pick<HostAdapter, "capabilities">;
  readonly runtime: RuntimeSeam;
  /** The ONE lease table (§5). Absent only where nothing can contend. */
  readonly leases?: LeaseTable;
  /**
   * A CONVERTED session (§5): the peer-mode authority that held the ACL is
   * gone, so this session takes no writes at all until an authority holding a
   * runtime takes it.
   */
  readonly readOnly?: boolean;
}

export interface OpPipeline {
  submit(member: number, principal: string, body: Record<string, unknown>): Effect[];
  /** The last seq this authority assigned. */
  worldSeq(): number;
  /** A new epoch: `(epoch, seq)` is the ordering, and seq does not reset (§6). */
  bumpEpoch(epoch: number): void;
}

type RejectCode =
  | "INVALID_MESSAGE"
  | "RATE_LIMITED"
  | "FORBIDDEN"
  | "LEASE_HELD"
  | "CONFLICT"
  | "READ_ONLY";

const frame = (type: MessageType, body: Record<string, unknown>): Envelope => ({
  v: PROTOCOL_VERSION,
  type,
  body,
});

export function createOpPipeline(options: OpPipelineOptions): OpPipeline {
  const { host, runtime, leases } = options;
  const now = host.capabilities.now;

  let epoch = options.epoch;
  let seq = options.worldSeq;

  /**
   * One token bucket per member, refilled from the clock rather than from a
   * timer — the engine owns no timers it did not inject, and a bucket that
   * needed one would make the refusal depend on when the host got round to
   * firing it.
   */
  const buckets = new Map<number, { tokens: number; at: number }>();

  const charge = (member: number, at: number): boolean => {
    const bucket = buckets.get(member) ?? { tokens: OPS_BURST, at };
    const elapsedSeconds = Math.max(0, at - bucket.at) / 1000;
    // Never past the burst, however long the session idled.
    const tokens = Math.min(OPS_BURST, bucket.tokens + elapsedSeconds * OPS_REFILL_PER_SECOND);
    if (tokens < 1) {
      buckets.set(member, { tokens, at });
      return false;
    }
    buckets.set(member, { tokens: tokens - 1, at });
    return true;
  };

  /** How long until one token is back, in milliseconds — the retry horizon. */
  const horizonMs = (member: number): number => {
    const bucket = buckets.get(member);
    if (bucket === undefined) return 0;
    const missing = Math.max(0, 1 - bucket.tokens);
    return Math.ceil((missing / OPS_REFILL_PER_SECOND) * 1000);
  };

  return {
    submit(member, principal, body) {
      // ONE clock sample per operation (§5). Two samples would let a lease
      // expire between the authorization check and the ordering, which is the
      // gap the single sample exists to close.
      const at = now();

      const reject = (rid: unknown, code: RejectCode, extra?: Record<string, unknown>): Effect[] => {
        const payload: Record<string, unknown> = { code, ...(extra ?? {}) };
        // `rid` is the client's own correlator; echo it when there is one to
        // echo. A frame too malformed to carry one still gets an answer.
        if (typeof rid === "string") payload["rid"] = rid;
        return [send(String(member), frame("op/reject", payload))];
      };

      const rid = body?.["rid"];

      // READ_ONLY answers "every re-submission before an assertion is
      // evaluated" (§9). It is checked ahead of everything stateful because
      // it is a property of the session, not of this op: nothing about the
      // path, the grant or the lease can change the answer, and evaluating an
      // assertion first would report a state this authority is not going to
      // act on.
      if (options.readOnly === true) return reject(rid, "READ_ONLY");

      // ---- rate (§7's second step) -------------------------------------
      if (!charge(member, at)) {
        return reject(rid, "RATE_LIMITED", { detail: `retry in ${horizonMs(member)}ms` });
      }

      // ---- grammar ------------------------------------------------------
      // A malformed frame never touches state.
      if (typeof rid !== "string" || !isValidIdentifier(rid)) return reject(rid, "INVALID_MESSAGE");
      const path = body["path"];
      if (!isObjectPath(path)) return reject(rid, "INVALID_MESSAGE");

      // The SHAPE of the precondition only: at most one form, each well
      // typed. Reads no state, which is what lets §7's "a malformed frame
      // never touches state" be true.
      if (!preconditionShape(body).ok) return reject(rid, "INVALID_MESSAGE");

      // ---- grant --------------------------------------------------------
      if (!runtime.can(principal, path)) return reject(rid, "FORBIDDEN");

      // ---- lease --------------------------------------------------------
      // Read from the one table, at the one clock sample. An expired lease is
      // already absent to `holderOf`, so a lapsed lease needs no sweep to
      // stop fencing.
      const lease = leases?.leaseOf(path);
      if (lease !== undefined && lease.holder !== String(member)) {
        // §9: the body "names holder and expiry".
        return reject(rid, "LEASE_HELD", { holder: lease.holder, expires_at: lease.expiresAt });
      }

      // ---- precondition (stateful, so it runs last of the checks) -------
      // After the grant and after the lease, both deliberately. A `CONFLICT`
      // body discloses whether the path is live, tombstoned or absent, its
      // seq, and the authority's retention floor — strictly more than the
      // `LEASE_HELD` body this module already withholds from an unentitled
      // principal. Run any earlier, it would be an oracle for an entity
      // `can()` would refuse to show anyone. The lease
      // comes first of the two because an in-memory table read is cheaper
      // than a possible store read, and because the holder is the actionable
      // fact while a foreign lease stands.
      const precondition = evaluatePrecondition(body, runtime.readPath(path), runtime.retentionFloor());
      if (!precondition.ok) {
        return precondition.code === "CONFLICT"
          ? reject(rid, "CONFLICT", { conflict: precondition.conflict })
          : reject(rid, "INVALID_MESSAGE");
      }

      // ---- order --------------------------------------------------------
      // Only now does the counter move. A refused op burns no seq: a gap is
      // what tells a client to re-fetch its snapshot (§6), and numbering a
      // rejection would manufacture one for a change that never happened.
      seq += 1;
      const wid = runtime.mintWid !== undefined ? runtime.mintWid() : host.capabilities.nonce();
      const record = { epoch, seq, path, intent: body["intent"], wid };

      return [
        // Persist strictly precedes publish (§9).
        storeOp(record),
        send(String(member), frame("op/accept", { rid, seq, wid })),
        publish(frame("op/apply", { ...record })),
      ];
    },

    worldSeq() {
      return seq;
    },

    bumpEpoch(next) {
      if (typeof next !== "number" || !Number.isInteger(next) || next <= epoch) {
        throw new Error(`epoch must move forward: ${String(next)} does not follow ${epoch}`);
      }
      epoch = next;
    },
  };
}
