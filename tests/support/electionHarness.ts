// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A deterministic, in-memory room of peers that can lose their authority and
 * elect another (design §3.3).
 *
 * Every peer is a real `createClient`; an authority is a real
 * `createAuthority`; candidacy is the real `onAuthorityLost`, and a claimant
 * takes the room over through the real assumption path. What the harness owns
 * is only what the design leaves to a host: the clock, the delivery of frames
 * (with a fixed latency between peers, so claims can cross), the liveness
 * verdicts, and the client's half of rule (ii) — adopt the strongest claim
 * seen, and re-attach to it claiming one's own member id.
 *
 * Nothing in it draws randomness or reads a wall clock, so two runs of the
 * same script produce the same trace.
 */
import { decodeFrame, encodeFrame, PROTOCOL_VERSION, type Envelope } from "../../src/codec.js";
import type { Effect } from "../../src/effects.js";
import type { HostCapabilities, VerifiedPrincipal } from "../../src/host.js";
import { createAuthority, type Authority } from "../../src/authority.js";
import { createClient, type Client } from "../../src/client.js";
import { CANDIDACY_TIMER, onAuthorityLost } from "../../src/candidacy.js";
import { claimEpoch, compareClaims, type Claim } from "../../src/elector.js";

/** What a peer did with each claim it observed, in order. */
export type Observation = "hold" | "retie" | "demote" | "adopt" | "ignore" | "kept";

interface Peer {
  readonly name: string;
  readonly client: Client;
  /** The authority this peer is seated at, by the name of the node that hosts it. */
  at?: string;
  /** Set once this peer has taken the room over. */
  authority?: Authority;
  /** The strongest claim this peer has adopted, as a client. */
  adopted?: Claim;
  /** When its candidacy timer fires, if one is armed. */
  candidacyAt?: number;
  readonly observations: Observation[];
  alive: boolean;
}

interface Scheduled {
  readonly at: number;
  readonly order: number;
  readonly run: () => void;
}

export interface ElectionRoom {
  /** The node hosting the first authority. */
  readonly origin: string;
  /** Peers joining the origin's room, in this order (so their member ids are 1, 2, …). */
  join(...names: string[]): void;
  /** The origin goes, without a word: a crash, a closed laptop. */
  crash(name: string): void;
  /**
   * The origin goes on purpose and hands the room on. `unreachable` is a peer it cannot reach: it is not named, and
   * it does not hear the handoff (the canonical race of §3.3).
   */
  handOff(name: string, unreachable?: string): void;
  /** The transport's liveness verdict about the authority reaches `name`, `afterMs` from now. */
  verdict(name: string, afterMs?: number): void;
  /** Run every scheduled delivery and timer, in time order, until nothing is left. */
  settle(): void;
  /** Which node each live peer is seated at, and who hosts. */
  seats(): Record<string, string | undefined>;
  /** Who hosts an authority that has not demoted. */
  authorities(): string[];
  /** The live roster an authority holds, by member id. */
  rosterAt(name: string): number[];
  memberOf(name: string): number | undefined;
  observations(name: string): readonly Observation[];
  /** Every `authority/claim` that left a node, in order, as `node:epoch/rank`. */
  readonly claims: string[];
  now(): number;
}

export function electionRoom(options: { readonly latencyMs?: number } = {}): ElectionRoom {
  const latency = options.latencyMs ?? 0;
  let clock = 0;
  let order = 0;
  let nonce = 0;
  const queue: Scheduled[] = [];
  const at = (delay: number, run: () => void): void => {
    queue.push({ at: clock + delay, order: (order += 1), run });
  };

  const capabilities: HostCapabilities = { now: () => clock, nonce: () => `n${(nonce += 1)}` };
  const host = {
    capabilities,
    verifyPrincipal: (credential: unknown): VerifiedPrincipal | null =>
      typeof credential === "string" ? { principal: credential, individuates: true } : null,
  };

  const origin = "origin";
  const authorities = new Map<string, Authority>();
  authorities.set(origin, createAuthority({ session: "room", snapshotFrom: "ops", host }));
  const peers = new Map<string, Peer>();
  const hosts = new Set<string>([origin]);
  const claims: string[] = [];

  /** The attachment a peer holds at a host. */
  const socket = (peer: string, hostName: string): string => `${peer}@${hostName}`;
  const ownerOf = (attachment: string): { peer: string; host: string } => {
    const [peer, hostName] = attachment.split("@") as [string, string];
    return { peer, host: hostName };
  };

  /** Route an authority's effects: sends to their attachment, publishes to everyone seated there. */
  const route = (hostName: string, effects: readonly Effect[]): void => {
    const authority = authorities.get(hostName)!;
    for (const effect of effects) {
      if (effect.kind === "send") toAttachment(effect.to, effect.frame);
      if (effect.kind === "publish") {
        for (const peer of peers.values()) {
          if (peer.alive && peer.at === hostName && authority.memberOf(socket(peer.name, hostName)) !== undefined) {
            toPeer(peer.name, effect.frame);
          }
        }
        // A claimant announces its OWN claim "on EVERY channel it still holds": point to point to each reachable
        // member too. A winner's claim forwarded by a demoted authority goes only to those still attached to it.
        const own = effect.frame.type === "authority/claim" && effect.frame.body["rank"] === authority.standing().rank;
        if (own && authority.demotedTo() === undefined) {
          claims.push(`${hostName}:${String(effect.frame.body["epoch"])}/${String(effect.frame.body["rank"])}`);
          for (const other of peers.values()) {
            if (other.name !== hostName && other.alive && other.at !== hostName) mesh(hostName, other.name, effect.frame);
          }
        }
      }
    }
  };

  const toAttachment = (attachment: string, frame: Envelope): void => {
    const { peer } = ownerOf(attachment);
    if (peer.startsWith("peer:")) {
      // A point-to-point reply to a claimant, not a seated attachment.
      const from = attachment.split("@")[1]!;
      mesh(from, peer.slice("peer:".length), frame);
      return;
    }
    toPeer(peer, frame);
  };

  /** A frame between two peers' tabs, over the mesh, after the latency. */
  const mesh = (from: string, to: string, frame: Envelope): void => {
    at(latency, () => {
      const peer = peers.get(to);
      if (peer === undefined || !peer.alive) return;
      if (peer.authority !== undefined && peer.authority.demotedTo() === undefined) {
        const before = peer.authority.standing();
        route(to, peer.authority.deliver(socket(`peer:${from}`, to), encodeFrame(frame)));
        const winner = peer.authority.demotedTo();
        if (winner !== undefined) {
          peer.observations.push("demote");
          standDown(peer, winner);
        } else {
          const after = peer.authority.standing();
          peer.observations.push(after.tiebreak !== before.tiebreak ? "retie" : frame.body["epoch"] as number < before.epoch ? "ignore" : "hold");
        }
        return;
      }
      observeAsClient(peer, frame);
    });
  };

  const asClaim = (body: Record<string, unknown>): Claim => ({
    epoch: body["epoch"] as number,
    rank: body["rank"] as number,
    tiebreak: body["tiebreak"] as string,
    last_seq: body["last_seq"] as number,
  });

  /** Rule (ii) at a client: the strongest claim seen is the authority, and the client re-attaches to it. */
  const observeAsClient = (peer: Peer, frame: Envelope): void => {
    if (frame.type !== "authority/claim") return;
    const claim = asClaim(frame.body);
    if (peer.adopted !== undefined && compareClaims(peer.adopted, claim) <= 0) {
      peer.observations.push("kept");
      return;
    }
    peer.observations.push("adopt");
    peer.adopted = claim;
    // An adoption cancels a candidacy that has not fired yet: someone already claimed.
    delete peer.candidacyAt;
    const winner = [...peers.values()].find((p) => p.client.member() === claim.rank || p.authority?.standing().rank === claim.rank);
    if (winner !== undefined && peer.at !== winner.name) attach(peer, winner.name);
  };

  const standDown = (peer: Peer, winner: Claim): void => {
    hosts.delete(peer.name);
    peer.adopted = winner;
    const host = [...peers.values()].find((p) => p.authority?.standing().rank === winner.rank && p.authority.demotedTo() === undefined);
    if (host !== undefined) attach(peer, host.name, ownMember(peer));
  };

  const ownMember = (peer: Peer): number | undefined => peer.authority?.standing().rank ?? peer.client.member();

  const toPeer = (name: string, frame: Envelope): void => {
    const peer = peers.get(name);
    if (peer === undefined || !peer.alive) return;
    for (const event of peer.client.receive(encodeFrame(frame))) {
      if (event.kind === "frame" && event.type === "authority/claim") observeAsClient(peer, frame);
      if (event.kind === "denied" && event.code === "NOT_AUTHORITY") {
        const claim = event.body["claim"];
        if (claim !== null && typeof claim === "object") {
          observeAsClient(peer, { v: PROTOCOL_VERSION, type: "authority/claim", body: claim as Record<string, unknown> });
        }
      }
    }
  };

  /** Seat a peer at a host. A peer that has a member id claims it, which is how a reservation converts. */
  const attach = (peer: Peer, hostName: string, member = peer.client.member()): void => {
    peer.at = hostName;
    const authority = authorities.get(hostName)!;
    const raw = decodeFrame(peer.client.hello());
    if (!raw.ok) throw new Error("the client's own hello does not decode");
    const body: Record<string, unknown> = { ...raw.envelope.body };
    delete body["resume"];
    if (member !== undefined) body["member"] = member;
    route(hostName, authority.deliver(socket(peer.name, hostName), encodeFrame({ v: PROTOCOL_VERSION, type: "session/hello", body })));
  };

  const fireCandidacy = (peer: Peer): void => {
    if (peer.candidacyAt === undefined || !peer.alive) return;
    delete peer.candidacyAt;
    const own = peer.client.roster().find((e) => e.member === peer.client.member())!;
    const authority = createAuthority({
      session: "room",
      snapshotFrom: "ops",
      host,
      elects: true,
      assume: {
        epoch: claimEpoch(peer.client.position()?.epoch ?? 0),
        lastSeq: peer.client.position()?.seq ?? 0,
        own,
        inherited: peer.client.roster(),
        departed: 0,
      },
    });
    peer.authority = authority;
    authorities.set(peer.name, authority);
    hosts.add(peer.name);
    peer.at = peer.name;
    route(peer.name, authority.start());
  };

  return {
    origin,
    join(...names) {
      for (const name of names) {
        const peer: Peer = { name, client: createClient({ credential: name, tag: name }), observations: [], alive: true };
        peers.set(name, peer);
        attach(peer, origin);
      }
    },
    crash(name) {
      if (name === origin) {
        hosts.delete(origin);
        return;
      }
      peers.get(name)!.alive = false;
    },
    handOff(name, unreachable) {
      const authority = authorities.get(name)!;
      const skipped = unreachable === undefined ? undefined : peers.get(unreachable)!.client.member();
      const { to, effects } = authority.handOff(skipped);
      hosts.delete(name);
      if (to === null) return;
      const successor = [...peers.values()].find((p) => p.client.member() === to)!;
      const handoff = effects.find((e) => e.kind === "publish" && e.frame.type === "authority/handoff");
      if (handoff === undefined || handoff.kind !== "publish") return;
      // The named successor assumes at once, at the handoff's epoch. The others learn of it from its claim.
      const body = handoff.frame.body as { epoch: number; world_seq: number };
      const own = successor.client.roster().find((e) => e.member === to)!;
      const next = createAuthority({
        session: "room",
        snapshotFrom: "ops",
        host,
        elects: true,
        assume: { epoch: body.epoch, lastSeq: body.world_seq, own, inherited: successor.client.roster(), departed: 0 },
      });
      successor.authority = next;
      authorities.set(successor.name, next);
      hosts.add(successor.name);
      successor.at = successor.name;
      route(successor.name, next.start());
    },
    verdict(name, afterMs = 0) {
      at(afterMs, () => {
        const peer = peers.get(name)!;
        if (!peer.alive || peer.at !== origin) return;
        const self = peer.client.member()!;
        const roster = peer.client.roster();
        const own = roster.find((e) => e.member === self)!;
        const authorityEntry = roster.find((e) => e.member === 0)!;
        const effects = onAuthorityLost({
          own: { member: self, tiebreak: own.tiebreak },
          authority: 0,
          highestSeenEpoch: peer.client.position()?.epoch ?? 0,
          lastSeq: peer.client.position()?.seq ?? 0,
          live: roster,
          currentGen: (member) => roster.find((e) => e.member === member)?.gen,
          nowMs: clock,
          verdict: { member: 0, gen: authorityEntry.gen },
        });
        for (const effect of effects) {
          if (effect.kind === "setTimer" && effect.name === CANDIDACY_TIMER) {
            peer.candidacyAt = effect.atMs;
            queue.push({ at: effect.atMs, order: (order += 1), run: () => fireCandidacy(peer) });
          }
        }
      });
    },
    settle() {
      for (let guard = 0; queue.length > 0; guard += 1) {
        if (guard > 10_000) throw new Error("the room never settled");
        queue.sort((a, b) => a.at - b.at || a.order - b.order);
        const next = queue.shift()!;
        clock = Math.max(clock, next.at);
        next.run();
      }
    },
    seats() {
      const out: Record<string, string | undefined> = {};
      for (const peer of peers.values()) if (peer.alive) out[peer.name] = peer.at;
      return out;
    },
    authorities() {
      return [...hosts].filter((h) => h !== origin && authorities.get(h)?.demotedTo() === undefined).sort();
    },
    rosterAt(name) {
      return authorities.get(name)!.roster().map((e) => e.member);
    },
    memberOf(name) {
      const peer = peers.get(name)!;
      return ownMember(peer);
    },
    observations(name) {
      return peers.get(name)!.observations;
    },
    claims,
    now: () => clock,
  };
}
