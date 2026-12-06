// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The roster: member ids (the join counter) and presence fan-out.
 *
 * The member id is load-bearing twice, and the design says so in one breath:
 * "it IS the election rank (§3.3 — the id itself, never an ordinal recomputed
 * over a set, so two claimants cannot collide) and the addressing key for
 * signal/state/presence (one MEMBER per attachment — a principal attached
 * twice is two members)".
 *
 * Three properties are easy to get subtly wrong, and each has a named
 * consequence in the design rather than a stylistic one.
 *
 * **Member 0 is a real member, and its mint advances the counter.** §9: "the
 * session creator SELF-MINTS a complete roster entry for member 0 at session
 * creation … and that mint ADVANCES the join counter like any other, so the
 * first attacher is member 1", and "Member 0 is in the roster like any other
 * member". A complete entry, not just an id and a tiebreak, "because every
 * rule that reads a roster entry reads the rest of it": without `gen` no
 * valid `presence/leave` can be constructed for the creator, so its ephemera
 * persist in every peer after it closes its tab — the ghost-mirror bug §10.6
 * calls structurally impossible, reintroduced by the one member that never
 * attached. And if the counter did not advance, the first attacher would be
 * welcomed as member 0 too; its op on a path the creator holds would read
 * *own holder → proceed* and write through a live foreign lease, the one
 * thing §5 calls structurally impossible.
 *
 * **Ids are minted above every id OBSERVED**, not above the live set (§6).
 * Reissuing a departed member's id would deliver its leases, its ephemera and
 * its signal traffic to whoever came next.
 *
 * **The roster is LIVE membership.** §6: a leave "removes the entry … that is
 * what makes `SESSION_FULL` a bound on concurrent participants rather than on
 * lifetime churn, and what keeps a snapshot from containing a departed peer".
 *
 * Sans-I/O: no imports, no ambient clock, no ambient randomness. Tiebreaks
 * come from the injected nonce, so the same sequence of calls produces the
 * same roster in any two runs.
 */

/** §7's aggregate ceiling: "roster cap per session (proposed 64; `SESSION_FULL`)". */
export const ROSTER_CAP = 64;

/**
 * One roster entry.
 *
 * §9 declares this shape identical to a `presence/join` body — "one roster
 * entry, two carriers: the welcome ships the set, the event ships one member
 * of it". It is declared once, here, because two declarations of one shape is
 * the drift that identity rule exists to stop.
 */
export interface RosterEntry {
  /** The join counter's value at mint. IS the election rank; compared first, lowest wins. */
  readonly member: number;
  /** The TRANSPORT generation: bumped on every fresh attach and every successful resume. */
  readonly gen: number;
  /** Authority-minted at attach. Breaks an exact rank tie; lowest wins. */
  readonly tiebreak: string;
  readonly principal: string;
  /** The host's verdict on whether this deployment can tell its attachers apart (§4). */
  readonly individuates: boolean;
  /** Presentation only: never an identity, never compared, never load-bearing (§9). */
  readonly tag?: string;
  /** Presentation only, like `tag`: an https URL of the .glb to draw this member as (protocol §4.6). */
  readonly avatar?: string;
}

/** Who is attaching, as the roster keeps them. */
export interface Attacher {
  principal: string;
  individuates: boolean;
  tag?: string;
  avatar?: string;
}

/** The longest avatar URL an authority keeps (protocol §4.6). */
export const AVATAR_MAX = 2048;

/**
 * A presented avatar as the authority keeps it: an absolute https URL of at
 * most AVATAR_MAX characters, unaltered; anything else is dropped.
 */
export function presentedAvatar(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > AVATAR_MAX || !value.startsWith("https://")) return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

export interface Roster {
  /** A fresh attachment: the next id, a new generation, a new tiebreak. */
  mint(who: Attacher): RosterEntry;
  /** Note an id seen elsewhere — an inherited roster, another authority's welcome (§6). */
  observe(member: number): void;
  get(member: number): RosterEntry | undefined;
  /** Live membership: a leave removes the entry and frees a seat. */
  remove(member: number): RosterEntry | undefined;
  /**
   * A successful resume or an honoured member claim: the same member and the
   * same tiebreak, at a NEW generation.
   *
   * It takes an entry rather than an id because the entry may be GONE: a peer
   * whose transport dropped got a `presence/leave` and every replica removed
   * it, and §6 requires the resume path to work anyway, keeping "its member
   * id, rank, and presence continuity". So the caller supplies what the
   * member was, and this re-seats it.
   */
  restore(entry: RosterEntry): RosterEntry;
  /**
   * A member presents itself again while attached (`presence/present`): the same seat, generation and tiebreak,
   * with the tag and avatar it now presents in place of the ones it had. Undefined when the member is not here.
   */
  present(member: number, presentation: { tag?: string; avatar?: string }): RosterEntry | undefined;
  /** Every live entry, ordered by member id so two replicas ship the same roster. */
  entries(): readonly RosterEntry[];
  /**
   * A reservation: an entry inherited at assumption that only its own member can redeem (§6, provisional). It is
   * not live: not in `entries`, not broadcast, not addressable, not in the candidacy ordinal. It does hold a seat.
   */
  reserved(member: number): RosterEntry | undefined;
  /** Every reservation still held, ordered by member id. */
  reservations(): readonly RosterEntry[];
  /** Give a reservation up. Undefined when none was held. */
  release(member: number): RosterEntry | undefined;
  /** Live entries and reservations together: what the ceiling counts. */
  size(): number;
  isFull(): boolean;
}

/**
 * A claimant's starting roster (§6): its own entry live, and the entries it inherits held as reservations. The
 * caller decides which inherited entries are kept; this module only holds them.
 */
export interface InheritedRoster {
  readonly own: RosterEntry;
  readonly reserved: readonly RosterEntry[];
  /** Ids the claimant observed and keeps out of circulation, whether or not it reserves them. */
  readonly observed: readonly number[];
}

export function createRoster(options: {
  nonce: () => string;
  /** The session's creator, self-minted as member 0. Ignored when the roster is inherited. */
  creator: Attacher;
  /** A roster taken over at assumption, in place of a creator's fresh one. */
  inherited?: InheritedRoster;
}): Roster {
  const { nonce } = options;
  const members = new Map<number, RosterEntry>();
  const reservations = new Map<number, RosterEntry>();

  /**
   * The join counter: the NEXT id to hand out. It only ever rises — `observe`
   * raises it and `remove` never lowers it, which is what keeps a departed
   * member's id out of circulation for good.
   */
  let next = 0;

  /**
   * Generations, kept per member and DELIBERATELY outliving the entry.
   *
   * A member that leaves and returns must get a higher generation than the
   * one whose `presence/leave` may still be in flight. Resetting with the
   * entry would let a stale liveness verdict match the new attachment and
   * drop a live participant from every roster — the failure §9 writes the
   * `gen` scoping rule to prevent.
   */
  const generations = new Map<number, number>();

  const build = (
    member: number,
    who: Attacher,
    tiebreak: string,
  ): RosterEntry => {
    const gen = (generations.get(member) ?? -1) + 1;
    generations.set(member, gen);
    // `tag` is written only when it exists. `exactOptionalPropertyTypes` is
    // on, and an explicit `tag: undefined` would put the key into the body a
    // welcome ships — a field the grammar does not carry.
    const entry: RosterEntry = {
      member,
      gen,
      tiebreak,
      principal: who.principal,
      individuates: who.individuates,
      ...(who.tag === undefined ? {} : { tag: who.tag }),
      ...(who.avatar === undefined ? {} : { avatar: who.avatar }),
    };
    return Object.freeze(entry);
  };

  const mintAt = (member: number, who: Attacher): RosterEntry => {
    const entry = build(member, who, nonce());
    members.set(member, entry);
    if (member >= next) next = member + 1;
    return entry;
  };

  const inherited = options.inherited;
  if (inherited === undefined) {
    // The creator, before anything else exists: self-minted, complete, and it
    // advances the counter — so the first attacher is member 1 (§9).
    mintAt(0, options.creator);
  } else {
    // A claimant's own entry goes live at assumption, as it was minted: it never
    // re-attaches to itself, so nothing else would ever make it live (§6).
    // Generations carry over, so a returning member comes back ABOVE the
    // generation its old authority gave it.
    const seen = (entry: RosterEntry): void => {
      generations.set(entry.member, Math.max(generations.get(entry.member) ?? -1, entry.gen));
      if (entry.member >= next) next = entry.member + 1;
    };
    members.set(inherited.own.member, Object.freeze({ ...inherited.own }));
    seen(inherited.own);
    for (const entry of inherited.reserved) {
      if (entry.member === inherited.own.member) continue;
      reservations.set(entry.member, Object.freeze({ ...entry }));
      seen(entry);
    }
    for (const member of inherited.observed) {
      if (Number.isInteger(member) && member >= next) next = member + 1;
    }
  }

  return {
    mint(who) {
      return mintAt(next, who);
    },

    observe(member) {
      // Ids arrive from other authorities' rosters, which is to say from the
      // wire, so this guards its input like anything else that does.
      if (typeof member !== "number" || !Number.isInteger(member) || member < 0) return;
      if (member >= next) next = member + 1;
    },

    get(member) {
      return members.get(member);
    },

    remove(member) {
      const entry = members.get(member);
      if (entry === undefined) return undefined;
      members.delete(member);
      return entry;
    },

    restore(entry) {
      // `build` reads the generations map, which outlives the entry, so a
      // re-seated member always comes back ABOVE the generation whose
      // `presence/leave` may still be in flight.
      const renewed = build(entry.member, entry, entry.tiebreak);
      // A reservation converts rather than adding a seat: a room of 40 that
      // loses its authority re-forms as 40 (§6).
      reservations.delete(entry.member);
      members.set(entry.member, renewed);
      if (entry.member >= next) next = entry.member + 1;
      return renewed;
    },

    present(member, presentation) {
      const entry = members.get(member);
      if (entry === undefined) return undefined;
      // The seat as it is, generation included: presenting is not a new attachment, so nothing that scopes by `gen` moves.
      const { tag: _tag, avatar: _avatar, ...seat } = entry;
      const presented: RosterEntry = Object.freeze({
        ...seat,
        ...(presentation.tag === undefined ? {} : { tag: presentation.tag }),
        ...(presentation.avatar === undefined ? {} : { avatar: presentation.avatar }),
      });
      members.set(member, presented);
      return presented;
    },

    entries() {
      return Object.freeze([...members.values()].sort((a, b) => a.member - b.member));
    },

    reserved(member) {
      return reservations.get(member);
    },

    reservations() {
      return Object.freeze([...reservations.values()].sort((a, b) => a.member - b.member));
    },

    release(member) {
      const entry = reservations.get(member);
      if (entry === undefined) return undefined;
      reservations.delete(member);
      return entry;
    },

    // A reservation holds its seat: "the slot belongs to the member returning
    // to claim it" (§6), so exempting it would hand that slot to a stranger.
    size() {
      return members.size + reservations.size;
    },

    isFull() {
      return members.size + reservations.size >= ROSTER_CAP;
    },
  };
}
