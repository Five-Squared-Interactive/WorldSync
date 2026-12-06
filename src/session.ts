// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The session —§2's `session-table` and the hello path that drives it.
 *
 * §2 gives the module "attached principals, resume tokens, liveness
 * bookkeeping". §3.1 gives the exchange: "Attaching is `session/hello`
 * carrying the protocol version, requested channels, an opaque credential
 * (§4), and optionally a resume token. The authority answers
 * `session/welcome` … or `session/deny` with an enumerated code."
 *
 * **Evaluation follows §7's written PATH, not §10.1's `alt` ladder.** §7:
 * "verify credential or resume token → roster lookup → individuation decision
 * → charge the hello → mint or restore, and welcome." §10.1's diagram lists
 * `SESSION_FULL` above `RESUME_EXPIRED`, but a mermaid `alt` is a set of
 * alternatives and not an order, and only one of the two is written as a
 * path. The path also gives the better behaviour: a valid resume restores a
 * member the session already knows, so refusing it at the ceiling would
 * strand a peer whose transport blipped behind the newcomers that took its
 * seat.
 *
 * **Effects address an ATTACHMENT, never a member.** §9 settles it on the one
 * case that could not work otherwise: `session/bye { superseded }` is "sent ON
 * the evicted attachment's own connection, which is what identifies it — it
 * names no member or `gen` because it needs none". Before a welcome there is
 * no member to address; during an eviction one member has two attachments.
 * This module owns the map between them, which is what §2 means by "attached
 * principals … liveness bookkeeping".
 *
 * Sans-I/O: the clock and the nonce arrive through the host, and so does the
 * one question only a host can answer — `verifyPrincipal`. Nothing here
 * reaches for a platform API, which is what makes the effect trace of a
 * scripted session byte-identical across two runs.
 */

import { PROTOCOL_VERSION, type Envelope, type MessageType } from "./codec.js";
import { publish, send, type Effect } from "./effects.js";
import type { HostAdapter } from "./host.js";
import type { LeaseTable } from "./leaseTable.js";
import { createRoster, presentedAvatar, type InheritedRoster, type Roster, type RosterEntry } from "./roster.js";
import { negotiate, type Capabilities } from "./negotiator.js";

/** The host's identity for one transport. Opaque to the engine. */
export type Attachment = string;

export interface SessionOptions {
  /** The session id a welcome names. */
  readonly session: string;
  /** The current epoch. Ordering is lexicographic `(epoch, seq)` (§6). */
  readonly epoch: number;
  /** The world sequence a joiner fetches its snapshot at (§6), when the session was made. */
  readonly worldSeq: number;
  /**
   * The world sequence now: the last seq ordered. A welcome names the
   * CURRENT `(epoch, world_seq)` (§6), so a joiner applies the next op
   * rather than reading every later one as a gap. Absent: `worldSeq`.
   */
  readonly worldSeqNow?: () => number;
  /** `"ops"` in peer-authority mode, else the URL of the snapshot (§6). */
  readonly snapshotFrom: "ops" | string;
  /** Member 0: the creator self-mints a complete entry at creation (§9). */
  readonly creator: { readonly principal: string; readonly individuates: boolean; readonly tag?: string };
  /** A roster taken over at assumption (§6), in place of the creator's fresh one. */
  readonly inherited?: InheritedRoster;
  readonly host: Pick<HostAdapter, "capabilities" | "verifyPrincipal">;
  /**
   * The ONE lease table (§5), when this deployment has one. Optional because
   * this module only ever RELEASES through it — a session with no contention
   * has nothing to arbitrate, and solo mode does not instantiate the engine
   * at all.
   */
  readonly leases?: LeaseTable;
}

export interface Session {
  /** One `session/hello`, from an attachment that may be brand new. */
  hello(attachment: Attachment, body: Record<string, unknown>): Effect[];
  /** A `session/bye` from a client: the graceful departure. */
  bye(attachment: Attachment, body: Record<string, unknown>): Effect[];
  /**
   * The transport binding's liveness verdict (§3.3) — never ops-channel
   * silence, and never a heartbeat, because "the protocol defines no
   * heartbeat message at all". Scoped by generation, and DISCARDED when that
   * generation is stale.
   */
  lost(member: number, gen: number): Effect[];
  /** A new epoch: resume tokens are voided and every lease lapses (§5, §6). */
  bumpEpoch(epoch: number): Effect[];
  /**
   * The re-attach window has closed (§6): every reservation still held is given up, with one
   * `presence/leave { reason: "lost" }` each, so no ghost outlives the election.
   */
  closeReservations(): Effect[];
  roster(): readonly RosterEntry[];
  /**
   * An attached member presents itself again (`presence/present`): its roster entry, and what a resume would re-seat
   * it as, take the new tag and avatar. Undefined when the attachment holds no seat.
   */
  present(attachment: Attachment, presentation: { tag?: string; avatar?: string }): RosterEntry | undefined;
  /**
   * The two directions of the map this module owns (§2: "attached
   * principals … liveness bookkeeping"). The authority needs both: a
   * member-addressed effect from the lease handler has to reach a socket,
   * and a socket's liveness verdict has to name a member and its `gen`.
   */
  memberOf(attachment: Attachment): number | undefined;
  attachmentOf(member: number): Attachment | undefined;
}

type DenyCode = "UNSUPPORTED_VERSION" | "UNAUTHENTICATED" | "SESSION_FULL" | "RESUME_EXPIRED" | "FORBIDDEN";

/** What a resume token buys back: the member it belongs to, as it was. */
interface ResumeRecord {
  readonly entry: RosterEntry;
}

const frame = (type: MessageType, body: Record<string, unknown>): Envelope => ({
  v: PROTOCOL_VERSION,
  type,
  body,
});

export function createSession(options: SessionOptions): Session {
  const { host, leases } = options;
  const roster: Roster = createRoster({
    nonce: host.capabilities.nonce,
    creator: options.creator,
    ...(options.inherited === undefined ? {} : { inherited: options.inherited }),
  });

  let epoch = options.epoch;

  /** attachment → member. The liveness bookkeeping §2 names. */
  const attachments = new Map<Attachment, number>();
  /** member → attachment, so an eviction can find the connection to close. */
  const connections = new Map<number, Attachment>();
  /**
   * Resume tokens, authority-local (§6). Voided wholesale by an epoch bump,
   * because "a claimant cannot validate a dead authority's tokens".
   */
  const resumeTokens = new Map<string, ResumeRecord>();
  /**
   * The ONE live token per member — the index that makes that property true.
   *
   * Every successful hello mints a token, and a member can be re-seated by
   * three different paths, so without this the tokens accumulate: a member
   * re-seated by a CLAIM would leave the token from its first welcome live,
   * and replaying that older token later evicts whoever legitimately holds
   * the member now. An already-superseded connection taking the session back
   * from the current one: a session hijack.
   *
   * Voiding is on RE-SEATING, not on departure. §6 is explicit that a peer
   * whose transport drops "returns on the same-authority `resume` fast path
   * and keeps its member and rank" — so a member removed by a liveness
   * verdict keeps its token, and voiding there would close the one door the
   * token exists to open.
   */
  const liveToken = new Map<number, string>();

  const deny = (attachment: Attachment, code: DenyCode, extra?: Record<string, unknown>): Effect[] => [
    send(attachment, frame("session/deny", extra === undefined ? { code } : { code, ...extra })),
  ];

  /** The roster entry as a wire body. One shape, two carriers (§9). */
  const asBody = (entry: RosterEntry): Record<string, unknown> => ({ ...entry });

  const detach = (member: number): void => {
    const attachment = connections.get(member);
    if (attachment !== undefined) {
      connections.delete(member);
      attachments.delete(attachment);
    }
  };

  /**
   * Seat a member on an attachment and produce the welcome plus the join.
   *
   * The `presence/join` rides on a RESUME as well as a fresh attach, and §6
   * spends a paragraph on why: a peer whose transport dropped was removed
   * from every replica's roster, so a silent resume would leave the authority
   * and the replicas disagreeing — "invisible until an election, where the
   * claimant would deny or fresh-join a peer with unbroken continuity".
   */
  const welcome = (attachment: Attachment, entry: RosterEntry, capabilities: Capabilities): Effect[] => {
    attachments.set(attachment, entry.member);
    connections.set(entry.member, attachment);

    // One live token per member: whatever this member last held stops working
    // the moment it is re-seated, by whichever path re-seated it.
    const superseded = liveToken.get(entry.member);
    if (superseded !== undefined) resumeTokens.delete(superseded);
    const token = host.capabilities.nonce();
    resumeTokens.set(token, { entry });
    liveToken.set(entry.member, token);

    return [
      send(
        attachment,
        frame("session/welcome", {
          session: options.session,
          member: entry.member,
          gen: entry.gen,
          tiebreak: entry.tiebreak,
          epoch,
          world_seq: options.worldSeqNow?.() ?? options.worldSeq,
          channels: [...capabilities.channels],
          roster: roster.entries().map(asBody),
          snapshot_from: options.snapshotFrom,
          resume: token,
        }),
      ),
      publish(frame("presence/join", asBody(entry))),
    ];
  };

  /**
   * "A hello claiming a member that is currently LIVE evicts the older
   * attachment (`session/bye { reason: "superseded" }` to it) — the newest
   * holder of the credential wins" (§6). The bye names no member and no
   * generation because the connection it travels on is the identification.
   */
  const evict = (member: number): Effect[] => {
    const previous = connections.get(member);
    if (previous === undefined) return [];
    detach(member);
    return [send(previous, frame("session/bye", { reason: "superseded" }))];
  };

  /** Remove a member and say so once. `presence/leave` is the ONE departure signal (§9). */
  const depart = (entry: RosterEntry, reason: "bye" | "lost"): Effect[] => {
    roster.remove(entry.member);
    detach(entry.member);
    // Not a documented rule: §5 says expiry and epoch bumps lapse leases and
    // is silent on departure. The lease table already carries the judgement in
    // `releaseAllFor` — "a member left; its leases must not pin objects until
    // their TTLs run out" — and this is where it is owed. No `lease/lapsed`
    // is broadcast: the design ties that message to the sweep and says
    // correctness never depends on it.
    leases?.releaseAllFor(String(entry.member));
    return [publish(frame("presence/leave", { member: entry.member, gen: entry.gen, reason }))];
  };

  return {
    hello(attachment, body) {
      const hello: Record<string, unknown> =
        body !== null && typeof body === "object" && !Array.isArray(body) ? body : {};

      // 1. Version and channels. Cheapest first, and §10.1 puts the version
      //    alternative first for a reason: a client from another protocol
      //    generation also has a channel list this engine does not know, and
      //    telling it the channels are wrong sends it to fix the wrong thing.
      const negotiated = negotiate({ v: hello["v"], channels: hello["channels"] });
      if (!negotiated.ok) {
        if (negotiated.code === "UNSUPPORTED_VERSION") {
          return deny(attachment, "UNSUPPORTED_VERSION", { versions: [...negotiated.versions] });
        }
        // Not a deny: `session/deny`'s code set is closed and holds nothing
        // meaning "your channel list is malformed", while INVALID_MESSAGE is
        // defined as exactly that and is "never fatal to the session".
        return [send(attachment, frame("error/notice", { code: "INVALID_MESSAGE", detail: negotiated.detail }))];
      }
      const capabilities = negotiated.capabilities;

      // 2. "verify credential or resume token" (§7). The resume path is
      //    checked first and does not fall through: a token this authority
      //    did not mint, or minted before an epoch bump, is RESUME_EXPIRED
      //    and the client's business is to say hello again without it.
      const offered = hello["resume"];
      if (offered !== undefined) {
        if (typeof offered !== "string") return deny(attachment, "RESUME_EXPIRED");
        const record = resumeTokens.get(offered);
        if (record === undefined) return deny(attachment, "RESUME_EXPIRED");
        // Spent on use. A token that survived its own use would let a copy of
        // it attach as the same member from somewhere else.
        resumeTokens.delete(offered);
        const evicted = evict(record.entry.member);
        return [...evicted, ...welcome(attachment, roster.restore(record.entry), capabilities)];
      }

      const verified = host.verifyPrincipal(hello["credential"]);
      if (verified === null) return deny(attachment, "UNAUTHENTICATED");

      // 3. Roster lookup and the individuation decision (§7).
      const claimed = hello["member"];
      if (claimed !== undefined && verified.individuates) {
        if (typeof claimed !== "number" || !Number.isInteger(claimed)) return deny(attachment, "FORBIDDEN");
        // A reservation is exactly what a claim exists to redeem (§6).
        const entry = roster.get(claimed) ?? roster.reserved(claimed) ?? resumedEntryFor(claimed);
        // "an explicit refusal beats a mystery rank change" (§6): a claim the
        // authority cannot honour is DENIED, never downgraded to a fresh join.
        if (entry === undefined) return deny(attachment, "FORBIDDEN");
        if (entry.principal !== verified.principal || entry.individuates !== verified.individuates) {
          return deny(attachment, "FORBIDDEN");
        }
        const evicted = evict(entry.member);
        return [...evicted, ...welcome(attachment, roster.restore(entry), capabilities)];
      }
      // Where the credential does not individuate, the claim is IGNORED and
      // the attacher joins fresh (§6). Honouring it would let any bearer of a
      // shared capability evict any other.

      // 4. Mint. The ceiling applies to a NEW seat only — a resume or an
      //    honoured claim re-seats a member the session already counted.
      if (roster.isFull()) return deny(attachment, "SESSION_FULL");
      const tag = hello["tag"];
      const avatar = presentedAvatar(hello["avatar"]);
      const entry = roster.mint({
        principal: verified.principal,
        individuates: verified.individuates,
        ...(typeof tag === "string" ? { tag } : {}),
        ...(avatar === undefined ? {} : { avatar }),
      });
      return welcome(attachment, entry, capabilities);
    },

    bye(attachment, _body) {
      // The graceful two-step is a composition no document writes as one
      // exchange: §9 gives `session/bye` as either-direction and
      // `presence/leave` as "the ONE departure signal", and §6 says a leave
      // removes the entry. This is the only reading consistent with both, and
      // the `reason` is `"bye"` because the departure was announced.
      const member = attachments.get(attachment);
      if (member === undefined) return [];
      const entry = roster.get(member);
      if (entry === undefined) {
        detach(member);
        return [];
      }
      return depart(entry, "bye");
    },

    lost(member, gen) {
      const entry = roster.get(member);
      if (entry === undefined) return [];
      // §9, as a MUST: "An authority MUST discard a liveness verdict whose
      // `gen` is not the member's current one." The scenario it is written
      // against is a silent socket death under a 15 s ICE-consent timer,
      // resumed in 2 s — an unscoped leave would drop a live participant from
      // every roster, unaddressable and denied at the next election.
      if (entry.gen !== gen) return [];
      return depart(entry, "lost");
    },

    bumpEpoch(next) {
      // §6: ordering is lexicographic `(epoch, seq)` and `seq` never resets.
      // An epoch that went backwards would sort a dead fork's frames above
      // the live chain's.
      if (typeof next !== "number" || !Number.isInteger(next) || next <= epoch) {
        throw new Error(`epoch must move forward: ${String(next)} does not follow ${epoch}`);
      }
      epoch = next;
      // "Tokens are authority-local state and are voided by every epoch bump"
      // (§6), and "an authority restart or epoch bump lapses all leases" (§5).
      resumeTokens.clear();
      liveToken.clear();
      leases?.lapseAll();
      return [];
    },

    closeReservations() {
      const effects: Effect[] = [];
      for (const entry of roster.reservations()) {
        roster.release(entry.member);
        effects.push(publish(frame("presence/leave", { member: entry.member, gen: entry.gen, reason: "lost" })));
      }
      return effects;
    },

    roster() {
      return roster.entries();
    },

    present(attachment, presentation) {
      const member = attachments.get(attachment);
      if (member === undefined) return undefined;
      const entry = roster.present(member, presentation);
      if (entry === undefined) return undefined;
      // A resume re-seats the member as its token recorded it, so the record follows what it now presents.
      const token = liveToken.get(member);
      if (token !== undefined && resumeTokens.has(token)) resumeTokens.set(token, { entry });
      return entry;
    },

    memberOf(attachment) {
      return attachments.get(attachment);
    },

    attachmentOf(member) {
      return connections.get(member);
    },
  };

  /**
   * A member the roster no longer holds, recovered from an unspent resume
   * token so an honoured claim can re-seat it.
   *
   * §6 requires the post-election path to work for a member whose transport
   * already died — the claimant checks "its replicated roster's entry for
   * that member", and a peer marked lost is gone from it. The token records
   * what the member WAS, which is the same validation material.
   */
  function resumedEntryFor(member: number): RosterEntry | undefined {
    for (const record of resumeTokens.values()) {
      if (record.entry.member === member) return record.entry;
    }
    return undefined;
  }
}
