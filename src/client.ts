// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The client — what a shell runs to be IN a session.
 *
 * Sans-I/O like the authority it talks to: frames in, events out, and the
 * frames a shell needs to send. No socket, no timer, no clock. The shell
 * owns the WebSocket and the render loop; this owns the protocol.
 *
 * Why a client lives in the engine package at all: §2 defines the engine
 * as "the §9 grammar as types + codec" plus the modules, and every rule a
 * client must follow — the gen-scoped leave, roster replacement, the gap
 * rule — is a rule of that grammar. Written in a shell it would be a
 * second, drifting copy of what the codec and the elector already know.
 *
 * The rules, each a MUST or a stated identity in §9, are quoted at the
 * code that implements them.
 */

import { decodeFrame, encodeFrame, PROTOCOL_VERSION, type Envelope, type MessageType } from "./codec.js";
import { reactToOrderedFrame } from "./elector.js";
import type { Channel } from "./negotiator.js";
import type { RosterEntry } from "./roster.js";
import { readSnapshotBody, type PathStamp } from "./snapshot.js";

export type { PathStamp } from "./snapshot.js";

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
export interface Quat {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}
export interface Pose {
  readonly position: Vec3;
  readonly orientation: Quat;
}

export interface ClientOptions {
  /** The opaque credential (§4). The host on the far side verifies it; this side never reads it. */
  readonly credential: string;
  /** A display label, presentation only (§9's `tag?`). */
  readonly tag?: string;
  /** The avatar to be drawn as, presentation only: an https URL of a .glb (protocol §4.6). */
  readonly avatar?: string;
  /** Requested channels. The WebSocket binding has only the ordered one (Annex A). */
  readonly channels?: readonly Channel[];
}

/** Where this client stands in the ordered stream: the position §6's gap rule compares against. */
export interface ClientPosition {
  readonly attachedEpoch: number;
  readonly localSeq: number;
}

export type ClientEvent =
  | {
      readonly kind: "welcomed";
      readonly session: string;
      readonly member: number;
      readonly epoch: number;
      readonly worldSeq: number;
      readonly snapshotFrom: string;
      readonly roster: readonly RosterEntry[];
    }
  | { readonly kind: "denied"; readonly code: string; readonly body: Record<string, unknown> }
  | { readonly kind: "bye"; readonly reason?: string }
  | { readonly kind: "joined"; readonly entry: RosterEntry }
  | { readonly kind: "left"; readonly member: number; readonly gen: number; readonly reason: string }
  | { readonly kind: "transform"; readonly member: number; readonly position: Vec3; readonly orientation: Quat }
  | { readonly kind: "cursor"; readonly member: number; readonly body: Record<string, unknown> }
  | { readonly kind: "chat"; readonly member: number; readonly text: string }
  /** A member presented itself again: its roster entry now carries this tag and avatar, and no others. */
  | { readonly kind: "presented"; readonly member: number; readonly tag?: string; readonly avatar?: string }
  | {
      readonly kind: "applied";
      readonly epoch: number;
      readonly seq: number;
      readonly path: string;
      readonly intent: unknown;
      readonly wid: string;
    }
  /** §6: re-fetch the snapshot at `snapshot_from` and resume from its `world_seq`. */
  | { readonly kind: "refetch" }
  /** The authority is going on purpose, and names who takes the session over (design §3.3, graceful handoff). */
  | { readonly kind: "handoff"; readonly to: number; readonly epoch: number; readonly worldSeq: number }
  | { readonly kind: "notice"; readonly code: string; readonly detail?: string }
  /** The answer to one of this client's `lease/take` or `lease/refresh`, by its rid. */
  | {
      readonly kind: "lease";
      readonly rid: string;
      readonly granted: true;
      readonly path: string;
      readonly token: string;
      readonly expiresAt: number;
    }
  | { readonly kind: "lease"; readonly rid: string; readonly granted: false; readonly code: string; readonly holder?: string }
  /** The answer to this client's `snapshot/request`, its parts put back together: every path's last write. */
  | { readonly kind: "snapshot"; readonly rid: string; readonly worldSeq: number; readonly paths: ReadonlyMap<string, PathStamp> }
  /** Anything in the grammar this client does not interpret. Never silently eaten. */
  | { readonly kind: "frame"; readonly type: MessageType; readonly body: Record<string, unknown>; readonly seq?: number };

export interface Client {
  /** The frame to send first on every connection. Carries `resume` once a welcome has been seen (§6). */
  hello(): string;
  /** The credential the next `hello` carries, for a host that issues one per connection (a ticket that lapses). */
  useCredential(credential: string): void;
  /** One inbound text frame. Never throws on any input. */
  receive(text: string): ClientEvent[];
  /** A `state/transform` for this client's own pose, or null before a welcome. */
  transform(pose: Pose): string | null;
  /** A `presence/chat`, or null before a welcome. */
  chat(text: string): string | null;
  /**
   * A `presence/present`: this member presents itself again, with this tag and avatar and no others, or null before
   * a welcome. A later hello (a reconnect) presents the same.
   */
  present(presentation: { tag?: string; avatar?: string }): string | null;
  /** An `op/submit` of `intent` at `path` (an ordered write), or null before a welcome. */
  submit(path: string, intent: unknown, rid: string): string | null;
  /** A `lease/take` on `path`, answered by a `lease` event with this rid; or null before a welcome. */
  leaseTake(path: string, rid: string, ttlMs?: number): string | null;
  /** A `lease/refresh` of a granted lease by its token, or null before a welcome. */
  leaseRefresh(token: string, rid: string): string | null;
  /** A `lease/release` of a granted lease by its token, or null before a welcome. */
  leaseRelease(token: string, rid: string): string | null;
  /** A `snapshot/request`, answered by one `snapshot` event with this rid; or null before a welcome. */
  snapshotRequest(rid: string): string | null;
  /** The graceful departure. */
  bye(): string;
  member(): number | undefined;
  roster(): readonly RosterEntry[];
  position(): ClientPosition | undefined;
}

const frame = (type: MessageType, body: Record<string, unknown>): string =>
  encodeFrame({ v: PROTOCOL_VERSION, type, body });

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const isVec3 = (value: unknown): value is Vec3 =>
  value !== null &&
  typeof value === "object" &&
  ["x", "y", "z"].every((k) => typeof (value as Record<string, unknown>)[k] === "number");
const isQuat = (value: unknown): value is Quat =>
  value !== null &&
  typeof value === "object" &&
  ["x", "y", "z", "w"].every((k) => typeof (value as Record<string, unknown>)[k] === "number");

/** A roster entry off the wire, or undefined when it is not one. Shape-checked because the transport may not be honest (§7). */
function asEntry(value: unknown): RosterEntry | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (!isInt(v["member"]) || !isInt(v["gen"]) || typeof v["tiebreak"] !== "string") return undefined;
  if (typeof v["principal"] !== "string" || typeof v["individuates"] !== "boolean") return undefined;
  const entry: RosterEntry = {
    member: v["member"],
    gen: v["gen"],
    tiebreak: v["tiebreak"],
    principal: v["principal"],
    individuates: v["individuates"],
    ...(typeof v["tag"] === "string" ? { tag: v["tag"] } : {}),
    ...(typeof v["avatar"] === "string" ? { avatar: v["avatar"] } : {}),
  };
  return Object.freeze(entry);
}

/** The messages a client may SEND. One arriving here came from the wrong side of the seam. */
const CLIENT_TO_AUTHORITY: ReadonlySet<MessageType> = new Set<MessageType>([
  "session/hello",
  "op/submit",
  "lease/take",
  "lease/refresh",
  "lease/release",
  "checkpoint/propose",
  "snapshot/request",
]);

export function createClient(options: ClientOptions): Client {
  const channels: readonly Channel[] = options.channels ?? ["ops"];

  let self: number | undefined;
  let resume: string | undefined;
  /** What this member presents of itself: what it attached with, until it presents itself again. */
  let presentation: { tag?: string; avatar?: string } = {
    ...(options.tag === undefined ? {} : { tag: options.tag }),
    ...(options.avatar === undefined ? {} : { avatar: options.avatar }),
  };
  let position: ClientPosition | undefined;
  /**
   * Live membership, keyed by member. §6: "the roster … maintained by
   * presence/join/leave, IS the" client's view of who is in the room, and a
   * Map keeps `__proto__` a plain member like every other id.
   */
  const roster = new Map<number, RosterEntry>();
  /**
   * The highest `gen` seen per member, kept PAST the entry's removal. §9:
   * "a client MUST ignore a `presence/leave` whose `gen` is older than the
   * one it last saw for that member" — and the one it last saw may be from
   * a join that a leave then removed.
   */
  const lastGen = new Map<number, number>();

  const entries = (): readonly RosterEntry[] => [...roster.values()].sort((a, b) => a.member - b.member);

  const seat = (entry: RosterEntry): void => {
    roster.set(entry.member, entry);
    lastGen.set(entry.member, Math.max(lastGen.get(entry.member) ?? -1, entry.gen));
  };

  const notice = (code: string, detail?: string): ClientEvent =>
    detail === undefined ? { kind: "notice", code } : { kind: "notice", code, detail };

  const handle = (envelope: Envelope): ClientEvent[] => {
    const { type, body } = envelope;
    const raw = (): ClientEvent =>
      envelope.seq === undefined ? { kind: "frame", type, body } : { kind: "frame", type, body, seq: envelope.seq };
    if (CLIENT_TO_AUTHORITY.has(type)) return [notice("INVALID_MESSAGE", `${type} is not an authority message`)];

    switch (type) {
      case "session/welcome": {
        const member = body["member"];
        const epoch = body["epoch"];
        const worldSeq = body["world_seq"];
        const session = body["session"];
        const snapshotFrom = body["snapshot_from"];
        if (!isInt(member) || !isInt(epoch) || !isInt(worldSeq) || typeof session !== "string" || typeof snapshotFrom !== "string") {
          return [notice("INVALID_MESSAGE", "malformed session/welcome")];
        }
        // §9: "Adopting an authority REPLACES the window; it never merges
        // into it — as it replaces the ROSTER, for the same reason." A
        // client's roster "is whatever the new welcome ships, full stop".
        roster.clear();
        const shipped = Array.isArray(body["roster"]) ? (body["roster"] as unknown[]) : [];
        for (const raw of shipped) {
          const entry = asEntry(raw);
          if (entry !== undefined) seat(entry);
        }
        self = member;
        if (typeof body["resume"] === "string") resume = body["resume"];
        position = { attachedEpoch: epoch, localSeq: worldSeq };
        return [{ kind: "welcomed", session, member, epoch, worldSeq, snapshotFrom, roster: entries() }];
      }

      case "session/deny": {
        const code = typeof body["code"] === "string" ? body["code"] : "UNKNOWN";
        // A deny ends the attachment attempt: there is no member to speak
        // as until the next welcome. §6's RESUME_EXPIRED is the one deny
        // about the TOKEN — a new epoch voided it — and offering it again
        // would be refused forever, so it goes; a shell's reconnect
        // then sends a fresh hello and joins as a new member. Any other
        // deny keeps the token: the same-authority fast path is still the
        // right door when the transport comes back.
        self = undefined;
        position = undefined;
        if (code === "RESUME_EXPIRED") resume = undefined;
        return [{ kind: "denied", code, body }];
      }

      case "session/bye":
        return [typeof body["reason"] === "string" ? { kind: "bye", reason: body["reason"] } : { kind: "bye" }];

      case "presence/join": {
        const entry = asEntry(body);
        if (entry === undefined) return [notice("INVALID_MESSAGE", "malformed presence/join")];
        // A join for a KNOWN member is a resume at a new generation (§9:
        // "Broadcast on a successful RESUME too"). One entry per member.
        seat(entry);
        return [{ kind: "joined", entry }];
      }

      case "presence/leave": {
        const member = body["member"];
        const gen = body["gen"];
        const reason = typeof body["reason"] === "string" ? body["reason"] : "lost";
        if (!isInt(member) || !isInt(gen)) return [notice("INVALID_MESSAGE", "malformed presence/leave")];
        // §9, a MUST: "a client MUST ignore a `presence/leave` whose `gen`
        // is older than the one it last saw for that member". The verdict
        // that lands after a resume would otherwise drop a live participant.
        const seen = lastGen.get(member);
        if (seen !== undefined && gen < seen) return [];
        roster.delete(member);
        return [{ kind: "left", member, gen, reason }];
      }

      case "state/transform": {
        const member = body["member"];
        if (!isInt(member)) return [notice("INVALID_MESSAGE", "state/transform names no member")];
        // The authority publishes to ALL, the sender included. The client's
        // own echo is not news, and a shell that moved its avatar to it
        // would jitter against itself.
        if (member === self) return [];
        if (!isVec3(body["position"]) || !isQuat(body["orientation"])) {
          return [notice("INVALID_MESSAGE", "malformed state/transform")];
        }
        return [{ kind: "transform", member, position: body["position"], orientation: body["orientation"] }];
      }

      case "state/cursor": {
        const member = body["member"];
        if (!isInt(member)) return [notice("INVALID_MESSAGE", "state/cursor names no member")];
        if (member === self) return [];
        return [{ kind: "cursor", member, body }];
      }

      case "presence/chat": {
        const member = body["member"];
        const text = body["text"];
        if (!isInt(member) || typeof text !== "string") return [notice("INVALID_MESSAGE", "malformed presence/chat")];
        return [{ kind: "chat", member, text }];
      }

      case "presence/present": {
        const member = body["member"];
        if (!isInt(member)) return [notice("INVALID_MESSAGE", "presence/present names no member")];
        const tag = typeof body["tag"] === "string" ? body["tag"] : undefined;
        const avatar = typeof body["avatar"] === "string" ? body["avatar"] : undefined;
        const known = roster.get(member);
        if (known !== undefined) {
          const { tag: _tag, avatar: _avatar, ...rest } = known;
          seat(Object.freeze({ ...rest, ...(tag === undefined ? {} : { tag }), ...(avatar === undefined ? {} : { avatar }) }));
        }
        return [{ kind: "presented", member, ...(tag === undefined ? {} : { tag }), ...(avatar === undefined ? {} : { avatar }) }];
      }

      case "op/apply": {
        const epoch = body["epoch"];
        const seq = body["seq"];
        const path = body["path"];
        const wid = body["wid"];
        if (!isInt(epoch) || !isInt(seq) || typeof path !== "string" || typeof wid !== "string") {
          return [notice("INVALID_MESSAGE", "malformed op/apply")];
        }
        // Before a welcome there is no position to compare against, and §6
        // scopes `op/apply` to the current authority's CONNECTION — a frame
        // with no attachment behind it has no authority behind it.
        if (position === undefined) return [];
        const reaction = reactToOrderedFrame(position, { epoch, seq });
        if (reaction.kind === "ignore") return [];
        if (reaction.kind === "refetch") return [{ kind: "refetch" }];
        position = { attachedEpoch: position.attachedEpoch, localSeq: seq };
        return [{ kind: "applied", epoch, seq, path, intent: body["intent"], wid }];
      }

      // Leases and snapshot parts are also passed on as they came, for whatever else reads the raw frames (the writer).
      case "lease/grant": {
        const rid = body["rid"];
        const path = body["path"];
        const token = body["token"];
        const expiresAt = body["expires_at"];
        if (typeof rid !== "string" || typeof path !== "string" || typeof token !== "string" || typeof expiresAt !== "number") {
          return [notice("INVALID_MESSAGE", "malformed lease/grant")];
        }
        return [raw(), { kind: "lease", rid, granted: true, path, token, expiresAt }];
      }

      case "lease/deny": {
        const rid = body["rid"];
        const code = body["code"];
        if (typeof rid !== "string" || typeof code !== "string") return [notice("INVALID_MESSAGE", "malformed lease/deny")];
        const holder = body["holder"];
        return [raw(), { kind: "lease", rid, granted: false, code, ...(typeof holder === "string" ? { holder } : {}) }];
      }

      case "snapshot/data": {
        const rid = body["rid"];
        const part = body["part"];
        const of = body["of"];
        const worldSeq = body["world_seq"];
        const text = body["body"];
        if (typeof rid !== "string" || !isInt(part) || !isInt(of) || of < 1 || part < 0 || part >= of || !isInt(worldSeq) || typeof text !== "string") {
          // Not a part this client reassembles (a runtime's own body): passed on as it came.
          return [raw()];
        }
        // Parts come in order on the ordered channel; any that arrive are held until all have.
        const held = snapshotParts.get(rid) ?? new Array<string | undefined>(of).fill(undefined);
        if (held.length !== of) return [raw()];
        held[part] = text;
        snapshotParts.set(rid, held);
        if (held.some((piece) => piece === undefined)) return [raw()];
        snapshotParts.delete(rid);
        const paths = readSnapshotBody(held.join(""));
        // A body of another shape (a runtime's own format) is still a frame the shell may read.
        if (paths === undefined) return [raw()];
        return [raw(), { kind: "snapshot", rid, worldSeq, paths }];
      }

      case "authority/handoff": {
        const to = body["to"];
        const epoch = body["epoch"];
        const worldSeq = body["world_seq"];
        if (!isInt(to) || !isInt(epoch) || !isInt(worldSeq)) return [notice("INVALID_MESSAGE", "malformed authority/handoff")];
        // A new authority voids every resume token (§3.3): offering this one there would only be refused.
        resume = undefined;
        return [{ kind: "handoff", to, epoch, worldSeq }];
      }

      case "error/notice": {
        const code = typeof body["code"] === "string" ? body["code"] : "UNKNOWN";
        return [typeof body["detail"] === "string" ? notice(code, body["detail"]) : notice(code)];
      }

      default:
        return [envelope.seq === undefined ? { kind: "frame", type, body } : { kind: "frame", type, body, seq: envelope.seq }];
    }
  };

  let credential = options.credential;
  /** The parts of each snapshot asked for, by rid, until every one has come. */
  const snapshotParts = new Map<string, Array<string | undefined>>();
  /** A frame this member may send only once seated. */
  const seatedFrame = (type: MessageType, body: Record<string, unknown>): string | null =>
    self === undefined ? null : frame(type, body);

  return {
    useCredential(next) {
      credential = next;
    },
    hello() {
      const body: Record<string, unknown> = { v: PROTOCOL_VERSION, channels: [...channels], credential };
      // `tag?` and `resume?`: written only when they exist, because the
      // grammar carries optional fields and not `undefined` values.
      if (presentation.tag !== undefined) body["tag"] = presentation.tag;
      if (presentation.avatar !== undefined) body["avatar"] = presentation.avatar;
      if (resume !== undefined) body["resume"] = resume;
      return frame("session/hello", body);
    },

    receive(text) {
      const decoded = decodeFrame(text);
      if (!decoded.ok) return [decoded.detail === undefined ? notice(decoded.code) : notice(decoded.code, decoded.detail)];
      return handle(decoded.envelope);
    },

    transform(pose) {
      if (self === undefined) return null;
      // No `member`: the authority stamps it from the attachment and would
      // discard anything this side claimed (the impersonation §6 closes).
      return frame("state/transform", { position: pose.position, orientation: pose.orientation });
    },

    chat(text) {
      if (self === undefined) return null;
      return frame("presence/chat", { text });
    },

    present(next) {
      if (self === undefined) return null;
      presentation = { ...(next.tag === undefined ? {} : { tag: next.tag }), ...(next.avatar === undefined ? {} : { avatar: next.avatar }) };
      return frame("presence/present", { ...presentation });
    },

    submit: (path, intent, rid) => seatedFrame("op/submit", { rid, path, intent }),
    leaseTake: (path, rid, ttlMs) => seatedFrame("lease/take", ttlMs === undefined ? { rid, path } : { rid, path, ttl: ttlMs }),
    leaseRefresh: (token, rid) => seatedFrame("lease/refresh", { rid, token }),
    leaseRelease: (token, rid) => seatedFrame("lease/release", { rid, token }),
    snapshotRequest: (rid) => seatedFrame("snapshot/request", { rid }),

    bye() {
      return frame("session/bye", { reason: "leaving" });
    },

    member: () => self,
    roster: entries,
    position: () => position,
  };
}
