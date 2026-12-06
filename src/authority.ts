// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The authority — the modules composed into one
 * `events in → effects out`, which is the shape §2 promises a host.
 *
 * Every other module in `src/` is pure and separately tested, and this file
 * is what joins them. A host adapter cannot be written against loose
 * modules: it would have to decode frames, route by type, translate the two
 * addressing schemes the modules use, and re-arm the lease sweep — which is
 * engine work, and §2 puts it on the engine's side of the seam ("the host
 * adapter is the only platform-aware code"). This is that engine work, in
 * one place, still sans-I/O: the clock and the nonce come from the host, and
 * every timer is an effect the host performs and reports back.
 *
 * **Two addressing schemes meet here, and this is the seam between them.**
 * The session addresses an ATTACHMENT — §9: `session/bye { superseded }` "is
 * sent ON the evicted attachment's own connection, which is what identifies
 * it" — because before a welcome there is no member to address. The lease
 * handler, op pipeline and checkpointer address a MEMBER (`send(String(member),
 * …)`), because a lease is held by a member (§5) and a member may change
 * attachments across a resume. Only the authority holds both maps, so it is
 * the one place `to: "1"` becomes `to: <that member's socket>`. A host that
 * received `to: "1"` would have nowhere to send it.
 *
 * **What this module does NOT do**, stated so the omissions read as
 * decisions: no attach-rate bucket (§7 puts it "in the host adapter, which
 * is also the only layer that HAS a network identity to key on"); no
 * state-channel tick enforcement (negotiated per binding; the WebSocket
 * binding has one channel). Election is opt-in: a fixed authority (instance,
 * endpoint) never demotes and refuses `authority/*` from a client, while one
 * created with `elects` (peer mode, §3.3) reacts to claims through the
 * elector and can be created by ASSUMING a session another authority held.
 *
 * **Assumption is one step with all of its consequences** (§3.3, §6), and
 * `start` returns them as one trace: the announcement claim; a
 * `presence/leave` for every inherited entry it cannot hold; the re-attach
 * window armed. Resume tokens and leases need no step of their own: an
 * assumed authority starts with none, so every token the dead one minted is
 * `RESUME_EXPIRED` here and every lease it granted has lapsed. Nor do the
 * floors of the snapshot it attached under: a successor with no co-resident
 * runtime answers with the runtime it has, whose floor is `"none"`, and never
 * passes an inherited one through (§9). An inherited floor would claim
 * answerability over every op since that snapshot, any of which may be a
 * delete it could not see.
 */

import { decodeFrame, PROTOCOL_VERSION, type Envelope, type MessageType } from "./codec.js";
import { publish, send, setTimer, type Effect, type SendEffect } from "./effects.js";
import type { HostAdapter } from "./host.js";
import { createCheckpointer } from "./checkpointer.js";
import { createLeaseTable } from "./leaseTable.js";
import { createLeaseHandler } from "./leases.js";
import { createOpPipeline } from "./opPipeline.js";
import { compareClaims, reactToClaim, redrawClaim, type Claim } from "./elector.js";
import { presentedAvatar, type RosterEntry } from "./roster.js";
import type { RuntimeSeam } from "./runtime.js";
import { createSession, type Attachment } from "./session.js";
import { snapshotFrames, SNAPSHOT_RID_MAX, type CommittedEntry, type PathStamp } from "./snapshot.js";

/** The one timer a fixed authority arms: the lease sweep (§5's `lease/lapsed` notice). */
export const LEASE_SWEEP_TIMER = "lease-sweep";
/**
 * How often the sweep runs. A notice, not the enforcement — "correctness
 * never depends on it" (§5): the lazy check on every op and lease request is
 * authoritative, so this cadence only bounds how late a `lease/lapsed` lands.
 */
export const LEASE_SWEEP_INTERVAL_MS = 1_000;

/** The timer an assumed authority arms: the end of the window in which inherited members may re-attach (§6). */
export const REATTACH_WINDOW_TIMER = "reattach-window";
/**
 * How long a claimant holds what it inherited for its members to come back to: "proposed 30 s from assumption,
 * bounded by the same reasoning as any other liveness timer" (§6). A ceiling on how long it carries ghosts, not a
 * promise: a member that comes back later joins fresh.
 */
export const REATTACH_WINDOW_MS = 30_000;

/**
 * Taking a session over (§3.3): after winning a candidacy, or on being named in `authority/handoff`.
 *
 * Everything here is what the claimant's own replica held when its authority went. Nothing is fetched: the
 * claimant's replica at `lastSeq` is canonical going forward.
 */
export interface Assumption {
  /** The epoch it takes the session at: one above the highest it has seen, or the handoff's. */
  readonly epoch: number;
  /** Where its replica stands. The chain continues from here; `seq` never resets (§6). */
  readonly lastSeq: number;
  /** Its own roster entry, as the old authority minted it. Live at once, and never a reservation. */
  readonly own: RosterEntry;
  /** The roster it last saw. Its own entry may be among them. */
  readonly inherited: readonly RosterEntry[];
  /** The member the loss verdict (or the handoff) was about, which is not kept for anyone to redeem. */
  readonly departed?: number;
  /**
   * What its replica held of the chain: the last write at every path, and the committed window, which it
   * serves in its own snapshot, because an authority serves what it replicated, never what it decided (§9).
   * Absent, it serves no paths and an empty window, which reads as unconfirmed everywhere and is never wrong.
   */
  readonly replica?: Replica;
}

/** A replica of the chain as a client keeps it: the snapshot it fetched, and everything ordered after it. */
export interface Replica {
  readonly paths: Readonly<Record<string, PathStamp>>;
  readonly committed: readonly CommittedEntry[];
}

export interface AuthorityOptions {
  /** The session id every welcome names. */
  readonly session: string;
  /** The current epoch. A fixed authority starts at 0 unless it is restarting. */
  readonly epoch?: number;
  /** Where this authority's counter continues from. `seq` never resets (§6). */
  readonly worldSeq?: number;
  /**
   * `"ops"` in peer-authority mode, else the URL a joiner fetches its snapshot
   * from (§6). Instance and endpoint hosts pass the world's own address.
   */
  readonly snapshotFrom: "ops" | string;
  /**
   * Member 0. §9: "the session creator SELF-MINTS a complete roster entry for
   * member 0 at session creation … It holds authority without ever having
   * attached". A fixed authority IS the creator, so the default names it.
   */
  readonly creator?: { readonly principal: string; readonly individuates: boolean; readonly tag?: string };
  readonly host: Pick<HostAdapter, "capabilities" | "verifyPrincipal">;
  /**
   * The co-resident runtime, when this deployment has one. Absent, this is a
   * pure-sync session (§9): every principal may write, no path has state,
   * and the retention floor is `"none"` — the sentinel for "answers about
   * nothing, ever", which refuses every absence assertion (§3.3).
   */
  readonly runtime?: RuntimeSeam;
  /**
   * Peer-authority mode (§3.3): react to `authority/claim` through the elector, and stand down when another claim
   * beats this one. Off, a claim from a client is refused, as at any fixed authority.
   */
  readonly elects?: boolean;
  /** Start by taking over a session another authority held, in place of creating one. Implies `elects`. */
  readonly assume?: Assumption;
}

export interface Authority {
  /** Arm what the engine needs armed. Call once, after construction. */
  start(): Effect[];
  /** One inbound text frame from an attachment. Never throws on any input. */
  deliver(attachment: Attachment, frame: string): Effect[];
  /**
   * The transport's liveness verdict for an attachment (§3.3): the socket
   * closed, the ICE consent timer fired. Never ops-channel silence.
   */
  detach(attachment: Attachment): Effect[];
  /** A timer the engine armed has fired. Timers it never armed are ignored. */
  timer(name: string): Effect[];
  roster(): readonly RosterEntry[];
  /**
   * Whether an attachment is seated, and as whom. A host performing a
   * `publish` needs it: "authority -> all" means every PARTICIPANT, and a
   * socket that is open but never said hello is not one.
   */
  memberOf(attachment: Attachment): number | undefined;
  /**
   * This authority is going on purpose (design §3.3, graceful handoff): tell every member who takes the session
   * over, with `authority/handoff { to, epoch: next, world_seq }`. The successor is the longest-present member
   * other than `leaving` (the departing host's own member, which goes with it) and the creator. Nobody else
   * here: hands on to nobody, and says nothing.
   */
  handOff(leaving?: number): { to: number | null; effects: Effect[] };
  /** This authority's own standing in the claim algebra: its member id at the epoch it holds. */
  standing(): Claim;
  /** The claim this authority demoted to, or undefined while it still holds the session. */
  demotedTo(): Claim | undefined;
}

/**
 * Pure sync (§9): "the sync authority mints only in a pure-sync session,
 * where there is no runtime". Everything may be written, nothing is
 * remembered, and absence can never be asserted — the conservative reading
 * for a party that holds no world state.
 */
export function pureSyncRuntime(): RuntimeSeam {
  return {
    can: () => true,
    readPath: () => ({ state: "absent", seq: 0 }),
    retentionFloor: () => "none",
  };
}

const frame = (type: MessageType, body: Record<string, unknown>): Envelope => ({
  v: PROTOCOL_VERSION,
  type,
  body,
});

export function createAuthority(options: AuthorityOptions): Authority {
  const { host } = options;
  const now = host.capabilities.now;
  const assumed = options.assume;
  const elects = options.elects === true || assumed !== undefined;
  const epoch = assumed?.epoch ?? options.epoch ?? 0;
  const worldSeq = assumed?.lastSeq ?? options.worldSeq ?? 0;
  const runtime = options.runtime ?? pureSyncRuntime();

  // What an assumed authority keeps of the roster it inherited (§6): an entry is
  // held for its member to redeem exactly when THAT entry individuates — per
  // entry, never per deployment — and everything else is dropped and said to
  // have left, the departed authority first among them.
  const inheritedOthers = (assumed?.inherited ?? []).filter((e) => e.member !== assumed?.own.member);
  const reserved = inheritedOthers.filter((e) => e.individuates && e.member !== assumed?.departed);
  const dropped = inheritedOthers
    .filter((e) => !reserved.includes(e))
    .sort((a, b) => a.member - b.member);

  // ONE lease table (§5), shared by every module that reads or writes it.
  const leases = createLeaseTable({ now });
  const ops = createOpPipeline({ epoch, worldSeq, host, runtime, leases });
  const session = createSession({
    session: options.session,
    epoch,
    worldSeq,
    worldSeqNow: () => ops.worldSeq(),
    snapshotFrom: options.snapshotFrom,
    creator: options.creator ?? { principal: "authority", individuates: true },
    ...(assumed === undefined
      ? {}
      : {
          inherited: {
            own: assumed.own,
            reserved,
            observed: assumed.inherited.map((e) => e.member),
          },
        }),
    host,
    leases,
  });
  const leaseHandler = createLeaseHandler({ leases, now });
  const checkpoints = createCheckpointer({ position: () => ({ epoch, seq: ops.worldSeq() }) });
  if (assumed?.replica !== undefined) checkpoints.adopt(assumed.replica.committed);

  /** The last write at every path: the body of this authority's snapshot. */
  const stamps = new Map<string, PathStamp>(Object.entries(assumed?.replica?.paths ?? {}));
  /** Keep the stamp of every op this authority orders, as it goes out. */
  const stamp = (effects: Effect[]): Effect[] => {
    for (const effect of effects) {
      if (effect.kind !== "publish" || effect.frame.type !== "op/apply") continue;
      const { path, seq, wid, intent } = effect.frame.body;
      if (typeof path === "string" && typeof seq === "number" && typeof wid === "string") stamps.set(path, { seq, wid, intent });
    }
    return effects;
  };

  /**
   * The floors this snapshot reports. With no co-resident runtime, `"none"` for both: such an authority can never
   * learn that a delete happened (intents are opaque here), so it answers about absence nowhere, whatever floors the
   * snapshot it attached under carried (§9). With a runtime, its retention floor, and `"none"` for the payload's
   * tombstone floor, because this payload ships no tombstones: a numeric floor would claim absence is answerable
   * where no tombstone was shipped.
   */
  const snapshotFloors = () => ({
    tombstoneFloor: "none" as const,
    retentionFloor: options.runtime === undefined ? ("none" as const) : runtime.retentionFloor(),
  });

  const notice = (attachment: Attachment, code: string, detail?: string): Effect[] => [
    send(attachment, frame("error/notice", detail === undefined ? { code } : { code, detail })),
  ];

  /**
   * Member-addressed effects become attachment-addressed. A member with no
   * live attachment (departed between the request and its answer, which a
   * pure function cannot make happen but a host can) has its reply dropped:
   * there is no socket to send it on, and inventing one is worse.
   */
  const toAttachments = (effects: readonly Effect[]): Effect[] => {
    const out: Effect[] = [];
    for (const effect of effects) {
      if (effect.kind !== "send") {
        out.push(effect);
        continue;
      }
      const member = Number(effect.to);
      const attachment = session.attachmentOf(member);
      if (attachment === undefined) continue;
      const readdressed: SendEffect = { kind: "send", to: attachment, frame: effect.frame };
      out.push(readdressed);
    }
    return out;
  };

  const entryOf = (member: number): RosterEntry | undefined => session.roster().find((e) => e.member === member);

  /** Relay an ephemeral frame to everyone, with `member` stamped by us — never by the sender. */
  const relay = (member: number, type: MessageType, body: Record<string, unknown>): Effect[] => {
    const stamped: Record<string, unknown> = { ...body, member };
    return [publish(frame(type, stamped))];
  };

  /** Relay a signal to the member it names, with the sender stamped (§10.8). */
  const signal = (attachment: Attachment, from: number, type: MessageType, body: Record<string, unknown>): Effect[] => {
    const to = body["to"];
    if (typeof to !== "number" || !Number.isInteger(to)) return notice(attachment, "INVALID_MESSAGE", "signal names no member");
    const target = session.attachmentOf(to);
    if (target === undefined) return notice(attachment, "INVALID_MESSAGE", `member ${to} is not in the room`);
    return [send(target, frame(type, { ...body, from }))];
  };

  const arm = (): Effect => setTimer(LEASE_SWEEP_TIMER, now() + LEASE_SWEEP_INTERVAL_MS);

  // This authority's standing in the claim algebra. Rank IS the member id
  // (§3.3): the claimant's own, or the creator's for a session it created.
  const ownMember = assumed?.own.member ?? 0;
  let ownTiebreak = assumed?.own.tiebreak ?? entryOf(0)?.tiebreak ?? "";
  const standing = (): Claim => ({ epoch, rank: ownMember, tiebreak: ownTiebreak, last_seq: ops.worldSeq() });
  const claimFrame = (claim: Claim): Envelope =>
    frame("authority/claim", { epoch: claim.epoch, rank: claim.rank, tiebreak: claim.tiebreak, last_seq: claim.last_seq });
  /** The claim this authority lost to. Once set, every request is answered with it (§3.3's obligations). */
  let winner: Claim | undefined;

  const asClaim = (body: Record<string, unknown>): Claim | undefined => {
    const { epoch: e, rank, tiebreak, last_seq: lastSeq } = body;
    const seq = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
    if (!seq(e) || !seq(rank) || !seq(lastSeq) || typeof tiebreak !== "string") return undefined;
    return { epoch: e, rank, tiebreak, last_seq: lastSeq };
  };

  /**
   * A claim, from wherever it arrived. Claims are evaluated on their contents alone, never by who sent them or on
   * which connection (§9: selection is a total function of the claim), so this runs before any principal check: a
   * rival claimant is not seated here and has no reason to be.
   */
  const onClaim = (attachment: Attachment, body: Record<string, unknown>): Effect[] => {
    const observed = asClaim(body);
    if (observed === undefined) return notice(attachment, "INVALID_MESSAGE", "a claim needs epoch, rank, tiebreak and last_seq");
    if (winner !== undefined) {
      // Already demoted: a still stronger claim is the new winner, and is passed on like the first.
      if (compareClaims(observed, winner) >= 0) return [];
      winner = observed;
      return [publish(claimFrame(observed))];
    }
    const reaction = reactToClaim(
      { highestSeenEpoch: epoch, own: { member: ownMember, tiebreak: ownTiebreak }, role: "acting", pending: standing() },
      observed,
    );
    switch (reaction.kind) {
      case "ignore":
        return [];
      case "hold":
        // This standing still wins. The rival learns so from this claim, sent back on the channel it came by.
        return [send(attachment, claimFrame(standing()))];
      case "retie": {
        // An exact tie on all three terms: draw again, so round two cannot tie identically (§9).
        ownTiebreak = redrawClaim(standing(), host.capabilities.nonce()).tiebreak;
        const again = claimFrame(standing());
        return [publish(again), send(attachment, again)];
      }
      case "demote":
      case "adopt":
        // Stand down, and forward the winner to every peer still attached, so none is stranded (§3.3).
        winner = reaction.winner;
        return [publish(claimFrame(reaction.winner))];
    }
  };

  /**
   * What a demoted authority answers (§3.3, §9's NOT_AUTHORITY row): every request kind through that kind's own
   * deny or reject, carrying the winning claim, so the sender re-attaches to the real authority. `lease/release`
   * gets nothing: the lease lapsed with the epoch. Undefined for frames that are not requests, which go on as before.
   */
  const refuse = (attachment: Attachment, type: MessageType, body: Record<string, unknown>, claim: Claim): Effect[] | undefined => {
    const rid = body["rid"] === undefined ? {} : { rid: body["rid"] };
    const answer = (kind: MessageType, extra: Record<string, unknown> = {}): Effect[] => [
      send(attachment, frame(kind, { ...rid, code: "NOT_AUTHORITY", ...extra, claim: { ...claim } })),
    ];
    switch (type) {
      case "session/hello":
        return [send(attachment, frame("session/deny", { code: "NOT_AUTHORITY", claim: { ...claim } }))];
      case "op/submit":
        return answer("op/reject");
      case "lease/take":
      case "lease/refresh":
        return answer("lease/deny");
      case "lease/release":
        return [];
      case "checkpoint/propose":
        return answer("checkpoint/reject", { actual: { epoch, seq: ops.worldSeq() } });
      case "snapshot/request":
        return answer("snapshot/reject");
      default:
        return undefined;
    }
  };

  return {
    start() {
      if (assumed === undefined) return [arm()];
      return [
        // The announcement first: it is what keeps a successor inside the claim algebra (§3.3).
        publish(claimFrame(standing())),
        ...dropped.map((e) => publish(frame("presence/leave", { member: e.member, gen: e.gen, reason: "lost" }))),
        setTimer(REATTACH_WINDOW_TIMER, now() + REATTACH_WINDOW_MS),
        arm(),
      ];
    },

    deliver(attachment, text) {
      // §7's order, first step: decode and size. A frame that fails here
      // touches nothing and is answered with the codec's own code.
      const decoded = decodeFrame(text);
      if (!decoded.ok) return notice(attachment, decoded.code, decoded.detail);
      const { type, body } = decoded.envelope;

      if (elects && type === "authority/claim") return onClaim(attachment, body);
      if (winner !== undefined) {
        const refused = refuse(attachment, type, body, winner);
        if (refused !== undefined) return refused;
      }

      // The session owns the attachment lifecycle, so the two messages that
      // change it go straight through.
      if (type === "session/hello") return session.hello(attachment, body);
      if (type === "session/bye") return session.bye(attachment, body);

      // Principal (§7's fourth step): everything else needs a member, and an
      // attachment that never said hello has presented no credential at all —
      // which is exactly what UNAUTHENTICATED means.
      const member = session.memberOf(attachment);
      if (member === undefined) return [send(attachment, frame("session/deny", { code: "UNAUTHENTICATED" }))];
      // A seated attachment always has a roster entry: departure removes both
      // together (session.depart). The fallback is defensive against a
      // future module that removes one without the other, and it refuses
      // rather than acting as nobody.
      const entry = entryOf(member) ?? { member, principal: "", individuates: false, gen: 0, tiebreak: "" };

      switch (type) {
        case "op/submit":
          return toAttachments(stamp(ops.submit(member, entry.principal, body)));
        case "lease/take":
          return toAttachments(leaseHandler.take(member, body));
        case "lease/refresh":
          return toAttachments(leaseHandler.refresh(member, body));
        case "lease/release":
          return toAttachments(leaseHandler.release(member, body));
        case "checkpoint/propose":
          return toAttachments(checkpoints.propose(member, body));
        case "snapshot/request": {
          // `snapshot/reject`'s only code is NOT_AUTHORITY (§9's error table),
          // and this authority has not demoted. A request for a snapshot the
          // welcome already said is a URL is a shape violation, answered the
          // way the checkpointer answers one: INVALID_MESSAGE cannot wear a
          // family reject it is not defined for.
          if (options.snapshotFrom !== "ops") {
            return notice(attachment, "INVALID_MESSAGE", `snapshot_from is ${options.snapshotFrom}; fetch it`);
          }
          // Every part echoes the rid, and a client reassembles by it.
          const rid = body["rid"];
          if (typeof rid !== "string" || rid.length === 0 || rid.length > SNAPSHOT_RID_MAX) {
            return notice(attachment, "INVALID_MESSAGE", "snapshot/request needs a rid");
          }
          const parts = snapshotFrames({ rid, worldSeq: ops.worldSeq(), committed: checkpoints.committed(), paths: stamps, ...snapshotFloors() });
          return parts.map((part) => send(attachment, part));
        }
        case "presence/chat": {
          const text = body["text"];
          if (typeof text !== "string") return notice(attachment, "INVALID_MESSAGE", "chat carries no text");
          return relay(member, type, { text });
        }
        case "presence/present": {
          // Kept as a hello's would be (protocol §4.6): a string tag; an avatar only when it is an https URL, unaltered.
          const tag = body["tag"];
          const avatar = presentedAvatar(body["avatar"]);
          const presentation = { ...(typeof tag === "string" ? { tag } : {}), ...(avatar === undefined ? {} : { avatar }) };
          if (session.present(attachment, presentation) === undefined) return [];
          return relay(member, type, presentation);
        }
        case "state/transform":
        case "state/cursor": {
          // The sender's `member` claim is overwritten, not validated: the
          // attachment IS the identity, and a claim that disagreed with it
          // is the impersonation §6 closes for member claims.
          const { member: _claimed, ...rest } = body;
          return relay(member, type, rest);
        }
        case "signal/offer":
        case "signal/answer":
        case "signal/candidate":
          return signal(attachment, member, type, body);
        case "authority/claim":
        case "authority/handoff":
          // Election is peer-authority's (§3.3). A fixed authority never
          // demotes, and hands off only when its own host says it is going
          // (`handOff`), never on a member's word; this module says so
          // rather than silently dropping.
          return notice(attachment, "INVALID_MESSAGE", `${type} has no meaning at a fixed authority`);
        default:
          // Every remaining type in the grammar is authority→client. One
          // arriving FROM a client is a shape violation whatever it claims
          // (§7's grammar step) — refused here, in the one place that lists
          // what a client may send, rather than in a set that shadowed it.
          return notice(attachment, "INVALID_MESSAGE", `${type} is not a client message`);
      }
    },

    detach(attachment) {
      const member = session.memberOf(attachment);
      if (member === undefined) return [];
      const entry = entryOf(member);
      if (entry === undefined) return [];
      // The verdict is scoped by the member's CURRENT generation, which is
      // what §9 requires of the host — the session discards a stale one.
      return session.lost(member, entry.gen);
    },

    timer(name) {
      if (name === REATTACH_WINDOW_TIMER) return session.closeReservations();
      if (name !== LEASE_SWEEP_TIMER) return [];
      return [...leaseHandler.sweep(), arm()];
    },

    roster() {
      return session.roster();
    },

    memberOf(attachment) {
      return session.memberOf(attachment);
    },

    handOff(leaving) {
      // Longest-present is the lowest id: ids are minted in arrival order (§6). Member 0 is the creator, who holds
      // authority without being a participant, so it is never handed to.
      const to = session
        .roster()
        .map((e) => e.member)
        .filter((m) => m !== 0 && m !== leaving)
        .sort((x, y) => x - y)[0];
      if (to === undefined) return { to: null, effects: [] };
      return { to, effects: [publish(frame("authority/handoff", { to, epoch: epoch + 1, world_seq: ops.worldSeq() }))] };
    },

    standing,

    demotedTo() {
      return winner === undefined ? undefined : { ...winner };
    },
  };
}
