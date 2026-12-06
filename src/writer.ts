// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The writer — the half of a client that submits ops and keeps account of
 * them across authority changes.
 *
 * Separate from `createClient` so a shell that only carries presence pays
 * nothing for it. It reads what the client emits (`observe`) and builds
 * `op/submit` frames itself; like the client it has no socket, timer or
 * clock.
 *
 * It holds three sets, each with its own rule, and the rules are not
 * copied between them:
 * - The committed WINDOW: the checkpoints the current chain accepted, most
 *   recent first. Adopting an authority empties it, and a snapshot's
 *   `committed` list replaces it. It is never merged, because a
 *   `checkpoint/accept` from a deposed fork is not part of the winner's
 *   chain.
 * - The PARKED set: submissions not yet answered, held while there is no
 *   authority to send them to. It is capped; going over drops the oldest
 *   and rolls it back at once, since a parked op was never ordered. A
 *   `READ_ONLY` refusal rolls back the whole set and stops submitting until
 *   the epoch moves on.
 * - The TRACKED set: accepted ops and checkpoints. An accept is not durable
 *   across an authority change, so every adoption and every observed epoch
 *   bump marks all of it unconfirmed. A whole snapshot confirms a
 *   checkpoint by membership of its `committed` list, field for field, and
 *   an op when the last write at its path is the wid its ack named. Both
 *   only for now: the item stays tracked and the next bump re-arms it.
 *   Going over the cap drops the oldest and says so; it is never rolled
 *   back, because the op may well have survived.
 *
 * Beside them it keeps a REPLICA: the last write at every path, from the
 * snapshot and every op applied after it, and the snapshot's floors. A
 * welcome empties both, and the next whole snapshot replaces them. In peer
 * mode the replica is what this client would take the session over with
 * (`replica()`), so it holds only what the surviving chain published.
 */

import { encodeFrame, PROTOCOL_VERSION } from "./codec.js";
import type { ClientEvent } from "./client.js";
import type { Replica } from "./authority.js";
import { readSnapshotBody, type PathStamp } from "./snapshot.js";

/** Parked submissions held during authority loss before the oldest is dropped. */
export const PARKED_OP_CAP = 256;
/** Accepted items tracked before the oldest is dropped. */
export const TRACKED_ITEM_CAP = 1024;
/** Checkpoints kept in the committed window from live accepts. */
export const COMMITTED_WINDOW_CAP = 16;
/** The local notice for a parked op dropped over the cap. Never on the wire. */
export const PARKED_OP_DROPPED = "PARKED_OP_DROPPED";

/** A floor is a seq, or `"none"` from an authority that can answer about nothing. */
export type Floor = number | "none";

/** One op to submit. At most one precondition: one per state the path can be in. */
export type SubmitRequest = { readonly path: string; readonly intent: unknown } & (
  | { readonly if_match?: number; readonly if_absent?: never; readonly if_tombstone?: never }
  | { readonly if_match?: never; readonly if_absent?: Floor; readonly if_tombstone?: never }
  | { readonly if_match?: never; readonly if_absent?: never; readonly if_tombstone?: number }
);

export interface CheckpointAccept {
  readonly epoch: number;
  readonly worldSeq: number;
  readonly stateRef: string;
}

export type TrackedItem =
  | {
      readonly kind: "op";
      readonly rid: string;
      readonly path: string;
      readonly seq: number;
      readonly wid: string;
      readonly confirmed: boolean;
    }
  | { readonly kind: "checkpoint"; readonly accept: CheckpointAccept; readonly confirmed: boolean };

export type WriterEvent =
  | { readonly kind: "accepted"; readonly rid: string; readonly seq: number; readonly wid: string }
  /** The authority refused the op: it was not applied. `NOT_AUTHORITY` parks it instead of forgetting it. */
  | { readonly kind: "rejected"; readonly rid: string; readonly code: string; readonly body: Record<string, unknown> }
  /** Undo this op's optimistic apply: it will never be ordered. */
  | { readonly kind: "rolledBack"; readonly rid: string; readonly path: string; readonly reason: "dropped" | "read-only" }
  | { readonly kind: "notice"; readonly code: string; readonly detail?: string }
  /** Every item listed may not have survived the authority change, until re-verified. */
  | { readonly kind: "unconfirmed"; readonly items: readonly TrackedItem[] }
  /** Tracking stopped for this item: its survival can no longer be checked. */
  | { readonly kind: "untracked"; readonly item: TrackedItem };

export interface Submission {
  readonly rid: string;
  /** The `op/submit` to send now, or null when the op is parked or refused. */
  readonly frame: string | null;
  readonly events: WriterEvent[];
}

export interface WriterOptions {
  readonly parkCap?: number;
  readonly trackCap?: number;
  readonly windowCap?: number;
}

export interface Writer {
  /** What the client emitted for one inbound frame. */
  observe(event: ClientEvent): WriterEvent[];
  submit(request: SubmitRequest): Submission;
  /** The parked ops' frames, in park order, once there is a writable authority; otherwise none. */
  resubmit(): string[];
  /** The authority is gone: whatever was in flight parks. */
  lost(): WriterEvent[];
  window(): readonly CheckpointAccept[];
  /** The floors of the last snapshot from the adopted authority, or undefined until one arrives. */
  floors(): { readonly tombstone: Floor; readonly retention: Floor } | undefined;
  /** The last write at every path and the window, as `createAuthority({ assume })` takes them. */
  replica(): Replica;
  tracked(): readonly TrackedItem[];
  /** The parked ops' rids, oldest first. */
  parked(): readonly string[];
  /** False after a `READ_ONLY` refusal, until the epoch moves on. */
  writable(): boolean;
}

interface Pending {
  readonly rid: string;
  readonly request: SubmitRequest;
  inFlight: boolean;
}

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

function asAccept(value: unknown): CheckpointAccept | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (!isInt(v["epoch"]) || !isInt(v["world_seq"]) || typeof v["state_ref"] !== "string") return undefined;
  return Object.freeze({ epoch: v["epoch"], worldSeq: v["world_seq"], stateRef: v["state_ref"] });
}

const asFloor = (value: unknown): Floor | undefined => (value === "none" || isInt(value) ? value : undefined);

const sameAccept =(a: CheckpointAccept, b: CheckpointAccept): boolean =>
  a.epoch === b.epoch && a.worldSeq === b.worldSeq && a.stateRef === b.stateRef;

/** The epoch a carried claim names, if the body carries one. */
const claimEpoch = (body: Record<string, unknown>): number | undefined => {
  const claim = body["claim"];
  if (claim === null || typeof claim !== "object") return undefined;
  const epoch = (claim as Record<string, unknown>)["epoch"];
  return isInt(epoch) ? epoch : undefined;
};

export function createWriter(options: WriterOptions = {}): Writer {
  const parkCap = options.parkCap ?? PARKED_OP_CAP;
  const trackCap = options.trackCap ?? TRACKED_ITEM_CAP;
  const windowCap = options.windowCap ?? COMMITTED_WINDOW_CAP;

  let next = 0;
  let attached = false;
  let readOnly = false;
  /** The highest epoch observed, from any frame that carries one. */
  let epoch: number | undefined;
  /** Unanswered submissions in submission order; a Map keeps it. */
  const pending = new Map<string, Pending>();
  let held: CheckpointAccept[] = [];
  /** The last write at every path, from the snapshot and every op applied after it. */
  let stamps = new Map<string, PathStamp>();
  let floors: { tombstone: Floor; retention: Floor } | undefined;
  /** Snapshot bodies still arriving, by rid. */
  const assembling = new Map<string, unknown[]>();
  let tracked: TrackedItem[] = [];

  const submitFrame = ({ rid, request }: Pending): string => {
    const body: Record<string, unknown> = { rid, path: request.path, intent: request.intent };
    if (request.if_match !== undefined) body["if_match"] = request.if_match;
    if (request.if_absent !== undefined) body["if_absent"] = request.if_absent;
    if (request.if_tombstone !== undefined) body["if_tombstone"] = request.if_tombstone;
    return encodeFrame({ v: PROTOCOL_VERSION, type: "op/submit", body });
  };

  const rollBack = (op: Pending, reason: "dropped" | "read-only"): WriterEvent => {
    pending.delete(op.rid);
    return { kind: "rolledBack", rid: op.rid, path: op.request.path, reason };
  };

  /** Park everything in flight, then hold the parked set to the cap by dropping the oldest. */
  const park = (): WriterEvent[] => {
    for (const op of pending.values()) op.inFlight = false;
    const events: WriterEvent[] = [];
    for (const op of pending.values()) {
      if (pending.size <= parkCap) break;
      events.push(rollBack(op, "dropped"), { kind: "notice", code: PARKED_OP_DROPPED, detail: op.request.path });
    }
    return events;
  };

  const rearm = (): WriterEvent[] => {
    tracked = tracked.map((item) => (item.confirmed ? { ...item, confirmed: false } : item));
    return tracked.length === 0 ? [] : [{ kind: "unconfirmed", items: tracked }];
  };

  /** Any epoch above the highest seen is a bump: the tracked set re-arms, and writes may resume. */
  const observeEpoch = (seen: number | undefined): WriterEvent[] => {
    if (seen === undefined || (epoch !== undefined && seen <= epoch)) return [];
    const first = epoch === undefined;
    epoch = seen;
    readOnly = false;
    return first ? [] : rearm();
  };

  const track = (item: TrackedItem): WriterEvent[] => {
    tracked = [...tracked, item];
    const events: WriterEvent[] = [];
    while (tracked.length > trackCap) {
      const [oldest, ...rest] = tracked;
      tracked = rest;
      if (oldest !== undefined) events.push({ kind: "untracked", item: oldest });
    }
    return events;
  };

  const onFrame = (type: string, body: Record<string, unknown>): WriterEvent[] => {
    switch (type) {
      case "op/accept": {
        const rid = body["rid"];
        const seq = body["seq"];
        const wid = body["wid"];
        if (typeof rid !== "string" || !isInt(seq) || typeof wid !== "string") return [];
        const op = pending.get(rid);
        if (op === undefined) return [];
        pending.delete(rid);
        return [
          { kind: "accepted", rid, seq, wid },
          ...track({ kind: "op", rid, path: op.request.path, seq, wid, confirmed: true }),
        ];
      }

      case "op/reject": {
        const rid = body["rid"];
        if (typeof rid !== "string" || !pending.has(rid)) return [];
        const code = typeof body["code"] === "string" ? body["code"] : "UNKNOWN";
        const rejected: WriterEvent = { kind: "rejected", rid, code, body };
        if (code === "NOT_AUTHORITY") {
          // Ask someone else: the op was never ordered here, so it waits for the winner.
          attached = false;
          return [rejected, ...observeEpoch(claimEpoch(body)), ...park()];
        }
        pending.delete(rid);
        if (code !== "READ_ONLY") return [rejected];
        // No principal can write while this authority holds the session. Stop, and retire every
        // optimistic apply still waiting, not only the one refused.
        readOnly = true;
        return [rejected, ...[...pending.values()].map((op) => rollBack(op, "read-only"))];
      }

      case "checkpoint/accept": {
        const accepted = asAccept(body);
        if (accepted === undefined) return [];
        const events = observeEpoch(accepted.epoch);
        held = [accepted, ...held].slice(0, windowCap);
        return [...events, ...track({ kind: "checkpoint", accept: accepted, confirmed: true })];
      }

      case "snapshot/data": {
        const rid = body["rid"];
        const part = body["part"];
        const of = body["of"];
        const committed = body["committed"];
        if (typeof rid !== "string" || !isInt(part) || !isInt(of) || part < 0 || part >= of || !Array.isArray(committed)) return [];
        // Parts arrive in order on the ordered channel. One out of order means this payload cannot be read.
        const sofar = part === 0 ? [] : assembling.get(rid);
        if (sofar === undefined || sofar.length !== part) {
          assembling.delete(rid);
          return [];
        }
        sofar.push(body["body"]);
        if (part < of - 1) {
          assembling.set(rid, sofar);
          return [];
        }
        assembling.delete(rid);
        // The whole payload is here. It replaces the window, the floors and the stamps, all three.
        held = committed.map(asAccept).filter((c): c is CheckpointAccept => c !== undefined);
        const tombstone = asFloor(body["tombstone_floor"]);
        const retention = asFloor(body["retention_floor"]);
        floors = tombstone === undefined || retention === undefined ? undefined : { tombstone, retention };
        const text = sofar.every((piece) => typeof piece === "string") ? sofar.join("") : undefined;
        const read = text === undefined ? undefined : readSnapshotBody(text);
        stamps = read ?? new Map();
        // A checkpoint survived if the window names it, field for field: a newer checkpoint does not cover an older
        // one. An op survived if the last write at its path is the wid its ack named.
        tracked = tracked.map((item) =>
          item.kind === "checkpoint"
            ? { ...item, confirmed: held.some((c) => sameAccept(c, item.accept)) }
            : { ...item, confirmed: read?.get(item.path)?.wid === item.wid },
        );
        return [];
      }

      case "authority/claim":
        return observeEpoch(isInt(body["epoch"]) ? body["epoch"] : undefined);

      default:
        return [];
    }
  };

  return {
    observe(event) {
      switch (event.kind) {
        case "welcomed": {
          // Adoption. Whatever was in flight went to a connection that is gone, the window
          // belongs to the chain just left, and no accept is durable across the change.
          const events = [...park(), ...observeEpoch(event.epoch)];
          attached = true;
          held = [];
          stamps = new Map();
          floors = undefined;
          assembling.clear();
          return events.some((e) => e.kind === "unconfirmed") ? events : [...events, ...rearm()];
        }
        case "denied": {
          attached = false;
          return [...observeEpoch(claimEpoch(event.body)), ...park()];
        }
        case "handoff":
          attached = false;
          return [...observeEpoch(event.epoch), ...park()];
        case "frame":
          return onFrame(event.type, event.body);
        case "applied":
          stamps.set(event.path, Object.freeze({ seq: event.seq, wid: event.wid, intent: event.intent }));
          return [];
        default:
          return [];
      }
    },

    submit(request) {
      const rid = `w${++next}`;
      if (readOnly) return { rid, frame: null, events: [{ kind: "rolledBack", rid, path: request.path, reason: "read-only" }] };
      const op: Pending = { rid, request, inFlight: attached };
      pending.set(rid, op);
      if (attached) return { rid, frame: submitFrame(op), events: [] };
      return { rid, frame: null, events: park() };
    },

    resubmit() {
      if (!attached || readOnly) return [];
      const frames: string[] = [];
      for (const op of pending.values()) {
        if (op.inFlight) continue;
        op.inFlight = true;
        frames.push(submitFrame(op));
      }
      return frames;
    },

    lost() {
      attached = false;
      return park();
    },

    window: () => held,
    floors: () => floors,
    replica: () => ({
      paths: Object.fromEntries([...stamps.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      committed: held.map((c) => ({ epoch: c.epoch, world_seq: c.worldSeq, state_ref: c.stateRef })),
    }),
    tracked: () => tracked,
    parked: () => [...pending.values()].filter((op) => !op.inFlight).map((op) => op.rid),
    writable: () => !readOnly,
  };
}
