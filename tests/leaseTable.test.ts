// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The lease table, shared with WorldOS.
 *
 * "Leases, not merge" is an anti-goal-level commitment: there is no CRDT and
 * no merge algorithm, so this table is the whole of the concurrency story for
 * contended state. §5 is emphatic about three things that are easy to get
 * subtly wrong, and each has tests here that fail loudly if they regress:
 *
 *  1. **The holder is the MEMBER**, not the principal and not the transport
 *     generation. One principal's two shells are two members and must not be
 *     able to corrupt one object between them; a member whose transport blips
 *     and resumes keeps its lease, because holding against `gen` would make
 *     the pipeline reject a resumed holder against its own lease for up to a
 *     full TTL.
 *  2. **Expiry is time, not connection lifetime** (C1). A lease outlives a
 *     connection only via refresh, and lapses on its own without anyone
 *     asking.
 *  3. **The table is arbitration, not state** (C4). An epoch bump or an
 *     authority restart lapses everything; entitlement is what persists, and
 *     that lives somewhere else entirely.
 *
 * The clock is injected. Nothing here may read an ambient one — enumerated
 * test 2 is byte-identical effect traces across runs.
 */
import { describe, expect, it } from "vitest";
import { createLeaseTable, LEASE_DEFAULT_TTL_MS, LEASE_MAX_TTL_MS, LEASE_CAP_PER_HOLDER } from "../src/leaseTable.js";

/** A clock the test drives by hand; the table must never look elsewhere. */
function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

const table = (c = clock()) => ({ c, t: createLeaseTable({ now: c.now }) });

describe("taking a lease (§5)", () => {
  it("grants a free path, with an expiry and a token", () => {
    const { c, t } = table();
    const r = t.take({ path: "entities/table-1", holder: "m1" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.lease.path).toBe("entities/table-1");
    expect(r.lease.holder).toBe("m1");
    expect(r.lease.expiresAt).toBe(c.now() + LEASE_DEFAULT_TTL_MS);
    expect(typeof r.lease.token).toBe("string");
    expect(r.lease.token.length).toBeGreaterThan(0);
  });

  it("refuses a second take while the lease is live, naming who holds it", () => {
    const { t } = table();
    t.take({ path: "entities/table-1", holder: "m1" });
    const r = t.take({ path: "entities/table-1", holder: "m2" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("LEASE_HELD");
    expect(r.heldBy).toBe("m1");
  });

  it("refuses a second take by the SAME PRINCIPAL's other member — two shells cannot corrupt one object", () => {
    // §5: entitlement is per-principal, arbitration per-member. The table
    // never sees principals, which is exactly why this holds: it cannot
    // accidentally treat two members as one.
    // Member ids follow §7's identifier grammar, which has no "#" in it —
    // the first draft of this test used "alice#1" and got BAD_HOLDER, which
    // is the table being right and the test being sloppy.
    const { t } = table();
    t.take({ path: "entities/table-1", holder: "alice.shell-1" });
    const r = t.take({ path: "entities/table-1", holder: "alice.shell-2" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("LEASE_HELD");
    if (!r.ok) expect(r.heldBy).toBe("alice.shell-1");
  });

  it("is idempotent for the holder: re-taking its own live lease extends rather than refuses", () => {
    const { c, t } = table();
    const first = t.take({ path: "p", holder: "m1" });
    c.advance(5_000);
    const again = t.take({ path: "p", holder: "m1" });
    expect(again.ok).toBe(true);
    if (!again.ok || !first.ok) return;
    expect(again.lease.expiresAt).toBe(c.now() + LEASE_DEFAULT_TTL_MS);
    expect(again.lease.token).toBe(first.lease.token);
  });

  it("grants a path whose previous lease has expired, to anyone", () => {
    const { c, t } = table();
    t.take({ path: "p", holder: "m1" });
    c.advance(LEASE_DEFAULT_TTL_MS + 1);
    const r = t.take({ path: "p", holder: "m2" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.lease.holder).toBe("m2");
  });

  it("honours a requested ttl, and caps it at the documented maximum", () => {
    const { c, t } = table();
    const short = t.take({ path: "a", holder: "m1", ttlMs: 1_000 });
    expect(short.ok && short.lease.expiresAt).toBe(c.now() + 1_000);
    const long = t.take({ path: "b", holder: "m1", ttlMs: LEASE_MAX_TTL_MS * 10 });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.code).toBe("BAD_TTL");
  });

  it("refuses a nonsensical ttl rather than granting something surprising", () => {
    const { t } = table();
    for (const ttlMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = t.take({ path: "p", holder: "m1", ttlMs });
      expect(r.ok, String(ttlMs)).toBe(false);
      if (!r.ok) expect(r.code).toBe("BAD_TTL");
    }
  });

  it("refuses a path that is not an identifier (§7), before it becomes a table key", () => {
    const { t } = table();
    for (const path of ["", "a b", "__proto__", "x".repeat(129), "a\\b"]) {
      const r = t.take({ path, holder: "m1" });
      expect(r.ok, JSON.stringify(path)).toBe(false);
      if (!r.ok) expect(r.code).toBe("BAD_PATH");
    }
  });

  it("refuses a path segment that is a traversal, which the character class alone allows", () => {
    // Found by mutation: removing the "." / ".." segment check broke no test.
    // `.` is inside §7's character class, so `..` passes the identifier
    // regex on its own — the segment rule is what refuses it, and nothing
    // was holding that rule down.
    const { t } = table();
    for (const path of ["..", ".", "a/../b", "a/./b", "entities/../secrets", "../"]) {
      const r = t.take({ path, holder: "m1" });
      expect(r.ok, JSON.stringify(path)).toBe(false);
      if (!r.ok) expect(r.code).toBe("BAD_PATH");
    }
  });

  it("refuses a path with too many segments or too much length", () => {
    const { t } = table();
    expect(t.take({ path: Array.from({ length: 17 }, () => "a").join("/"), holder: "m1" }).ok).toBe(false);
    expect(t.take({ path: Array.from({ length: 8 }, () => "a".repeat(100)).join("/"), holder: "m1" }).ok).toBe(false);
  });

  it("refuses a holder that is not an identifier", () => {
    const { t } = table();
    const r = t.take({ path: "p", holder: "not a member" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("BAD_HOLDER");
  });

  it("caps how many leases one holder may hold at once (§7)", () => {
    const { t } = table();
    for (let i = 0; i < LEASE_CAP_PER_HOLDER; i++) {
      expect(t.take({ path: `p${i}`, holder: "m1" }).ok, `lease ${i}`).toBe(true);
    }
    const over = t.take({ path: "one-too-many", holder: "m1" });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.code).toBe("LEASE_CAP");
    // Another member is unaffected — the cap is per holder, not global.
    expect(t.take({ path: "other", holder: "m2" }).ok).toBe(true);
  });

  it("does not count a holder's EXPIRED leases against its cap", () => {
    const { c, t } = table();
    for (let i = 0; i < LEASE_CAP_PER_HOLDER; i++) t.take({ path: `p${i}`, holder: "m1" });
    c.advance(LEASE_DEFAULT_TTL_MS + 1);
    expect(t.take({ path: "fresh", holder: "m1" }).ok).toBe(true);
  });
});

describe("refreshing (§5, C1)", () => {
  it("extends to now + ttl, so a lease outlives a connection only by asking", () => {
    const { c, t } = table();
    t.take({ path: "p", holder: "m1" });
    c.advance(20_000);
    const r = t.refresh({ path: "p", holder: "m1" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.lease.expiresAt).toBe(c.now() + LEASE_DEFAULT_TTL_MS);
  });

  it("refuses a refresh from anyone but the holder", () => {
    const { t } = table();
    t.take({ path: "p", holder: "m1" });
    const r = t.refresh({ path: "p", holder: "m2" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("NOT_HOLDER");
  });

  it("refuses a refresh of a lease that has already lapsed — it is not a resurrection", () => {
    const { c, t } = table();
    t.take({ path: "p", holder: "m1" });
    c.advance(LEASE_DEFAULT_TTL_MS + 1);
    const r = t.refresh({ path: "p", holder: "m1" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("NOT_FOUND");
  });

  it("refuses a refresh of a path nobody holds", () => {
    const { t } = table();
    const r = t.refresh({ path: "never-taken", holder: "m1" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("NOT_FOUND");
  });
});

describe("releasing (§5)", () => {
  it("ends a lease voluntarily and frees the path immediately", () => {
    const { t } = table();
    t.take({ path: "p", holder: "m1" });
    expect(t.release({ path: "p", holder: "m1" }).ok).toBe(true);
    expect(t.take({ path: "p", holder: "m2" }).ok).toBe(true);
  });

  it("refuses a release from anyone but the holder", () => {
    const { t } = table();
    t.take({ path: "p", holder: "m1" });
    const r = t.release({ path: "p", holder: "m2" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("NOT_HOLDER");
    expect(t.holderOf("p")).toBe("m1");
  });
});

describe("expiry is time, not connection lifetime (C1)", () => {
  it("reports a lapsed lease ONCE, so the authority can broadcast lease/lapsed", () => {
    const { c, t } = table();
    t.take({ path: "p", holder: "m1" });
    expect(t.sweep()).toEqual([]);
    c.advance(LEASE_DEFAULT_TTL_MS + 1);
    const lapsed = t.sweep();
    expect(lapsed).toHaveLength(1);
    expect(lapsed[0]).toMatchObject({ path: "p", holder: "m1" });
    // Reported once: a second sweep must not re-announce it, or every tick
    // would broadcast a lapse for every lease that ever expired.
    expect(t.sweep()).toEqual([]);
  });

  it("treats a path whose lease expired as free even before a sweep runs", () => {
    // The sweep exists to produce the broadcast, not to enforce the rule. A
    // table that only expires on sweep would hand out a live lease twice
    // whenever the host's timer was late.
    const { c, t } = table();
    t.take({ path: "p", holder: "m1" });
    c.advance(LEASE_DEFAULT_TTL_MS + 1);
    expect(t.holderOf("p")).toBeUndefined();
    expect(t.take({ path: "p", holder: "m2" }).ok).toBe(true);
  });

  it("expires exactly at its expiry, not a tick either side", () => {
    const { c, t } = table();
    const r = t.take({ path: "p", holder: "m1", ttlMs: 1_000 });
    expect(r.ok).toBe(true);
    c.advance(999);
    expect(t.holderOf("p")).toBe("m1");
    c.advance(1); // now === expiresAt
    expect(t.holderOf("p")).toBe("m1");
    c.advance(1);
    expect(t.holderOf("p")).toBeUndefined();
  });

  it("sweeps several lapses in one pass, oldest expiry first", () => {
    const { c, t } = table();
    t.take({ path: "late", holder: "m1", ttlMs: 3_000 });
    t.take({ path: "early", holder: "m2", ttlMs: 1_000 });
    c.advance(5_000);
    expect(t.sweep().map((l) => l.path)).toEqual(["early", "late"]);
  });
});

describe("the table is arbitration, not state (C4)", () => {
  it("lapses everything on an epoch bump or authority restart", () => {
    const { t } = table();
    t.take({ path: "a", holder: "m1" });
    t.take({ path: "b", holder: "m2" });
    const lapsed = t.lapseAll();
    expect(lapsed.map((l) => l.path).sort()).toEqual(["a", "b"]);
    expect(t.size()).toBe(0);
    expect(t.take({ path: "a", holder: "m3" }).ok).toBe(true);
  });

  it("drops every lease a departed member held, and says which", () => {
    // presence/leave means that member is gone; its leases must not pin
    // objects until their TTLs run out.
    const { t } = table();
    t.take({ path: "a", holder: "m1" });
    t.take({ path: "b", holder: "m1" });
    t.take({ path: "c", holder: "m2" });
    const dropped = t.releaseAllFor("m1");
    expect(dropped.map((l) => l.path).sort()).toEqual(["a", "b"]);
    expect(t.holderOf("c")).toBe("m2");
    expect(t.holderOf("a")).toBeUndefined();
  });
});

describe("determinism (#124 enumerated test 2's precondition)", () => {
  it("mints tokens from its own counter, so two identical runs agree exactly", () => {
    const run = (): string[] => {
      const { t } = table();
      const out: string[] = [];
      for (const [path, holder] of [["a", "m1"], ["b", "m2"], ["c", "m1"]] as const) {
        const r = t.take({ path, holder });
        if (r.ok) out.push(r.lease.token);
      }
      return out;
    };
    const first = run();
    expect(run()).toEqual(first);
    expect(new Set(first).size).toBe(first.length); // still unique within a run
  });

  it("reads only the injected clock", () => {
    // If the table reached for Date.now(), a clock frozen at 1000 could not
    // make a 30 s lease expire.
    const c = clock(1_000);
    const t = createLeaseTable({ now: c.now });
    t.take({ path: "p", holder: "m1" });
    c.advance(LEASE_DEFAULT_TTL_MS + 1);
    expect(t.holderOf("p")).toBeUndefined();
  });
});

describe("leaseOf — the whole record, for the refusal that names an expiry (#124)", () => {
  it("returns the live lease, not just its holder", () => {
    // `LEASE_HELD` "names holder and expiry" (§9), on both `lease/deny` and
    // `op/reject`. A caller holding only `holderOf` would have to take a lease
    // to learn the second half, which mutates the table in order to read it.
    let clock = 1_000;
    const table = createLeaseTable({ now: () => clock });
    const taken = table.take({ path: "entities/table-1", holder: "7", ttlMs: 30_000 });
    expect(taken.ok).toBe(true);
    const lease = table.leaseOf("entities/table-1");
    expect(lease).toEqual({ path: "entities/table-1", holder: "7", expiresAt: 31_000, token: "l1" });
  });

  it("treats an expired lease as absent, exactly as holderOf does", () => {
    // The lazy check is authoritative: a reader must never see a lease the
    // pipeline would already let someone write through.
    let clock = 1_000;
    const table = createLeaseTable({ now: () => clock });
    table.take({ path: "entities/table-1", holder: "7", ttlMs: 30_000 });
    clock = 31_001;
    expect(table.leaseOf("entities/table-1")).toBeUndefined();
    expect(table.holderOf("entities/table-1")).toBeUndefined();
  });

  it("says nothing about a path nobody holds", () => {
    expect(createLeaseTable({ now: () => 1_000 }).leaseOf("entities/never")).toBeUndefined();
  });
});
