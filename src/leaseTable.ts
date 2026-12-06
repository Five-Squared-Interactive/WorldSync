// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The lease table, shared with WorldOS.
 *
 * This is the whole concurrency story. There is no merge algorithm and no
 * CRDT (ANTI-GOALS: "No CRDTs — leases won"), so contended state is guarded
 * here or it is not guarded at all. §5's headline is that WorldOS
 * write-arbitration and sync leases are the SAME primitive: one table, owned
 * by the authority, wherever the authority runs. Two tables would open a
 * race that must never happen — a WorldOS write succeeding against a live sync lease.
 *
 * Three properties are load-bearing and each is easy to get subtly wrong:
 *
 * **The holder is the MEMBER.** Not the principal: entitlement is
 * per-principal, arbitration per-member, so one person's two shells cannot
 * corrupt one object — they are two members and the second gets LEASE_HELD
 * naming its own sibling. And not the transport generation `gen`: a member
 * whose transport blips resumes with the same member id and a NEW `gen`, so
 * holding against the generation would reject a resumed holder against its
 * own lease for up to a full TTL. This module never sees a principal or a
 * `gen` at all, which is the cheapest way to keep both true.
 *
 * **Expiry is time, never connection lifetime** (C1). A lease outlives a
 * connection only by being refreshed, and lapses on its own with nobody
 * asking. Note that `sweep()` exists to produce the `lease/lapsed`
 * broadcast, NOT to enforce expiry: every read already treats an expired
 * lease as absent, because a table that only expired on sweep would hand the
 * same path to two holders whenever the host's timer ran late.
 *
 * **The table is arbitration, not state** (C4, no required retention). It is
 * in-memory, never persisted, and an epoch bump or authority restart lapses
 * everything — clients re-`take`, and their entitlement is what persists,
 * somewhere else entirely.
 *
 * Sans-I/O: no imports, no ambient clock, no ambient randomness. The clock
 * is injected and tokens come from the table's own counter, so the same
 * sequence of calls produces the same tokens in any two runs.
 */

/** §7 — the documented lease bounds. */
export const LEASE_DEFAULT_TTL_MS = 30_000;
export const LEASE_MAX_TTL_MS = 300_000;
export const LEASE_CAP_PER_HOLDER = 32;

export interface Lease {
  /** The object this lease guards, e.g. `entities/table-1`. */
  path: string;
  /** The MEMBER holding it (§5). */
  holder: string;
  /** Absolute time, on the injected clock. */
  expiresAt: number;
  /** Identifies this grant across refreshes; stable until release. */
  token: string;
}

export type TakeFailure = "LEASE_HELD" | "LEASE_CAP" | "BAD_TTL" | "BAD_PATH" | "BAD_HOLDER";
export type TakeResult = { ok: true; lease: Lease } | { ok: false; code: TakeFailure; heldBy?: string };
export type HoldResult = { ok: true; lease: Lease } | { ok: false; code: "NOT_HOLDER" | "NOT_FOUND" };
export type ReleaseResult = { ok: true } | { ok: false; code: "NOT_HOLDER" | "NOT_FOUND" };

export interface LeaseTable {
  take(request: { path: string; holder: string; ttlMs?: number }): TakeResult;
  refresh(request: { path: string; holder: string; ttlMs?: number }): HoldResult;
  release(request: { path: string; holder: string }): ReleaseResult;
  /** Lapsed leases, each reported exactly once, oldest expiry first. */
  sweep(): Lease[];
  /** Epoch bump or authority restart: everything goes. */
  lapseAll(): Lease[];
  /** A member left; its leases must not pin objects until their TTLs run out. */
  releaseAllFor(holder: string): Lease[];
  /** The live holder, or undefined — an expired lease is already absent. */
  holderOf(path: string): string | undefined;
  /**
   * The live lease, or undefined.
   *
   * Exists because `lease/deny` and `op/reject` both carry `LEASE_HELD` with
   * a body that "names holder and expiry" (§9), and a caller with only
   * `holderOf` would have to probe the table to learn the second half —
   * mutating state to read it.
   */
  leaseOf(path: string): Lease | undefined;
  /**
   * The live lease a token names, or undefined.
   *
   * `lease/refresh` and `lease/release` address the TOKEN and not the path
   * (§9), which is what stops a client that re-took a path from refreshing
   * someone else's grant by naming it. An expired lease is absent here as it
   * is everywhere else: the lazy check is authoritative.
   */
  leaseByToken(token: string): Lease | undefined;
  /** How many leases are live right now. */
  size(): number;
}

/**
 * §7's identifier grammar, applied to paths and holders alike. Duplicated
 * from the codec rather than imported on purpose: the codec's copy guards
 * the WIRE, and this one guards a MAP KEY. They are the same rule today and
 * may not always be, and coupling two modules so one cannot tighten without
 * the other is the kind of shared helper that makes a security rule harder
 * to change than to leave wrong.
 */
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const RESERVED_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
/** A path is segments; 16 is far past anything §5 describes. */
const MAX_PATH_SEGMENTS = 16;
const MAX_PATH_LENGTH = 512;

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value) && !RESERVED_NAMES.has(value.toLowerCase());
}

/**
 * An object path: `/`-joined segments, each an identifier.
 *
 * §7 says the identifier grammar covers "op paths", and its character class
 * has no `/` in it — while §5's own worked example is `lease/take` on
 * `entities/table-1`, which has one. Taken literally the two cannot both
 * hold. Read as "a path is segments, each an identifier" they do, every
 * example in the design validates, and the rule §7 is actually protecting
 * (nothing that could be reinterpreted as a key, a traversal or a
 * prototype) is unchanged — a `..` segment fails the identifier test like
 * any other bad segment, because `.` is in the class but the reserved-name
 * check and the shape rules still apply per segment.
 *
 * This is a reading, not a literal rule: if the intended reading is the
 * literal one, §5's example is what changes, not this.
 */
function isObjectPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PATH_LENGTH) return false;
  const segments = value.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) return false;
  for (const segment of segments) {
    if (!isIdentifier(segment)) return false;
    // `.` and `..` pass the character class; they must not pass as segments.
    if (segment === "." || segment === "..") return false;
  }
  return true;
}

function ttlOrNull(ttlMs: number | undefined): number | null {
  if (ttlMs === undefined) return LEASE_DEFAULT_TTL_MS;
  if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs)) return null;
  if (ttlMs <= 0 || ttlMs > LEASE_MAX_TTL_MS) return null;
  return ttlMs;
}

export function createLeaseTable(options: { now: () => number }): LeaseTable {
  const now = options.now;
  // A plain Map, not an object: paths come from the wire, and a Map has no
  // prototype chain to pollute even if the identifier check ever loosened.
  const leases = new Map<string, Lease>();
  let counter = 0;

  /** Live iff its expiry has not passed. `expiresAt` itself is still live. */
  const isLive = (lease: Lease, at: number): boolean => lease.expiresAt >= at;

  const liveLease = (path: string): Lease | undefined => {
    const lease = leases.get(path);
    if (lease === undefined) return undefined;
    return isLive(lease, now()) ? lease : undefined;
  };

  const countFor = (holder: string, at: number): number => {
    let n = 0;
    for (const lease of leases.values()) if (lease.holder === holder && isLive(lease, at)) n++;
    return n;
  };

  return {
    take({ path, holder, ttlMs }) {
      if (!isObjectPath(path)) return { ok: false, code: "BAD_PATH" };
      if (!isIdentifier(holder)) return { ok: false, code: "BAD_HOLDER" };
      const ttl = ttlOrNull(ttlMs);
      if (ttl === null) return { ok: false, code: "BAD_TTL" };

      const at = now();
      const existing = leases.get(path);
      if (existing !== undefined && isLive(existing, at)) {
        // The holder re-taking its own live lease extends it and keeps its
        // token: a client that retries a take it never saw acked must not be
        // told its own object is held by someone, and must not be handed a
        // new token for a grant it already has.
        if (existing.holder !== holder) return { ok: false, code: "LEASE_HELD", heldBy: existing.holder };
        const extended: Lease = { ...existing, expiresAt: at + ttl };
        leases.set(path, extended);
        return { ok: true, lease: extended };
      }

      // The cap counts LIVE leases only — an expired one is already gone,
      // and counting it would lock a member out for a TTL after a burst.
      if (countFor(holder, at) >= LEASE_CAP_PER_HOLDER) return { ok: false, code: "LEASE_CAP" };

      counter += 1;
      const lease: Lease = { path, holder, expiresAt: at + ttl, token: `l${counter}` };
      leases.set(path, lease);
      return { ok: true, lease };
    },

    refresh({ path, holder, ttlMs }) {
      const lease = liveLease(path);
      // A lapsed lease is NOT_FOUND rather than refreshable: refresh extends
      // a grant, it does not resurrect one, and the path may already be held
      // by someone else by now.
      if (lease === undefined) return { ok: false, code: "NOT_FOUND" };
      if (lease.holder !== holder) return { ok: false, code: "NOT_HOLDER" };
      const ttl = ttlOrNull(ttlMs) ?? LEASE_DEFAULT_TTL_MS;
      const extended: Lease = { ...lease, expiresAt: now() + ttl };
      leases.set(path, extended);
      return { ok: true, lease: extended };
    },

    release({ path, holder }) {
      const lease = liveLease(path);
      if (lease === undefined) return { ok: false, code: "NOT_FOUND" };
      if (lease.holder !== holder) return { ok: false, code: "NOT_HOLDER" };
      leases.delete(path);
      return { ok: true };
    },

    sweep() {
      const at = now();
      const lapsed: Lease[] = [];
      for (const [path, lease] of leases) {
        if (!isLive(lease, at)) {
          lapsed.push(lease);
          // Deleted as it is reported, which is what makes the report
          // exactly-once: otherwise every tick would re-announce every lease
          // that ever expired.
          leases.delete(path);
        }
      }
      lapsed.sort((a, b) => (a.expiresAt === b.expiresAt ? (a.path < b.path ? -1 : 1) : a.expiresAt - b.expiresAt));
      return lapsed;
    },

    lapseAll() {
      const all = [...leases.values()];
      leases.clear();
      all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return all;
    },

    releaseAllFor(holder) {
      const dropped: Lease[] = [];
      for (const [path, lease] of leases) {
        if (lease.holder === holder) {
          dropped.push(lease);
          leases.delete(path);
        }
      }
      dropped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return dropped;
    },

    holderOf(path) {
      return liveLease(path)?.holder;
    },

    leaseOf(path) {
      return liveLease(path);
    },

    leaseByToken(token) {
      if (typeof token !== "string" || token.length === 0) return undefined;
      const at = now();
      for (const lease of leases.values()) {
        if (lease.token === token && isLive(lease, at)) return lease;
      }
      return undefined;
    },

    size() {
      const at = now();
      let n = 0;
      for (const lease of leases.values()) if (isLive(lease, at)) n++;
      return n;
    },
  };
}
