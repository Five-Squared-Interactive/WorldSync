// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The roster: member ids, the join counter, and live membership.
 *
 * Design §2: "member ids (the join counter), presence fan-out — the member id
 * is load-bearing twice: it IS the election rank (§3.3 — the id itself, never
 * an ordinal recomputed over a set, so two claimants cannot collide) and the
 * addressing key for signal/state/presence (one MEMBER per attachment — a
 * principal attached twice is two members)".
 *
 * Three rules here are ones the design spends paragraphs on because getting
 * them wrong is silent:
 *
 * **Member 0 is a real member.** §9: "the session creator SELF-MINTS a
 * complete roster entry for member 0 at session creation … and that mint
 * ADVANCES the join counter like any other, so the first attacher is member
 * 1", and "Member 0 is in the roster like any other member, which the
 * document also never said." The document then names exactly what breaks
 * otherwise: no valid `presence/leave` can be built for member 0, so the
 * creator's ephemera persist in every peer after it closes its tab — the
 * ghost-mirror bug §10.6 calls structurally impossible — and if the counter
 * does NOT advance, the first attacher collides onto member 0 and its op on
 * a path the creator holds reads *own holder → proceed*, writing straight
 * through a live foreign lease.
 *
 * **New ids are minted strictly above every id OBSERVED** (§6), not above
 * the current set. An id whose member has since left must never be reissued.
 *
 * **The roster is LIVE membership.** §6: `presence/leave` "removes the entry.
 * The roster is the LIVE membership — that is what makes `SESSION_FULL` a
 * bound on concurrent participants rather than on lifetime churn".
 */
import { describe, expect, it } from "vitest";
import { ROSTER_CAP, createRoster } from "../src/roster.js";

const nonces = () => {
  let n = 0;
  return () => `t${(n += 1)}`;
};

const newRoster = () =>
  createRoster({
    nonce: nonces(),
    creator: { principal: "creator", individuates: true },
  });

describe("member 0, the member that never attached (#124)", () => {
  it("exists in the roster from creation, with a COMPLETE entry", () => {
    const roster = newRoster();
    const zero = roster.get(0);
    expect(zero).toBeDefined();
    // Not an id and a tiebreak: every rule that reads a roster entry reads
    // the rest of it, and the document enumerates which rule needs which.
    expect(Object.keys(zero!).sort()).toEqual(["gen", "individuates", "member", "principal", "tiebreak"]);
    expect(zero!.member).toBe(0);
    expect(zero!.principal).toBe("creator");
    expect(zero!.individuates).toBe(true);
    expect(typeof zero!.gen).toBe("number");
    expect(typeof zero!.tiebreak).toBe("string");
  });

  it("advances the join counter, so the first attacher is member 1", () => {
    // The whole of §9's counter clause. If this returned 0, the attacher
    // would share the creator's member id and write through its leases.
    const roster = newRoster();
    expect(roster.mint({ principal: "alice", individuates: true }).member).toBe(1);
    expect(roster.mint({ principal: "bob", individuates: true }).member).toBe(2);
  });

  it("is in the entries a welcome ships, like any other member", () => {
    const roster = newRoster();
    roster.mint({ principal: "alice", individuates: true });
    expect(roster.entries().map((e) => e.member)).toEqual([0, 1]);
  });
});

describe("minting ids (#124)", () => {
  it("mints strictly above every id it has OBSERVED, not above the live set", () => {
    // §6: "New member ids are minted strictly above every id the claimant has
    // ever OBSERVED". A departed member's id must never come back — a lease,
    // a presence record or a signal addressed to the old holder would land on
    // the new one.
    const roster = newRoster();
    const alice = roster.mint({ principal: "alice", individuates: true });
    const bob = roster.mint({ principal: "bob", individuates: true });
    roster.remove(alice.member);
    roster.remove(bob.member);
    expect(roster.mint({ principal: "carol", individuates: true }).member).toBe(3);
  });

  it("mints above ids it merely saw, never having held them", () => {
    // A claimant inherits a roster it did not build. Ids it has seen in
    // someone else's welcome are observed, and minting under them would
    // collide two members across a fork.
    const roster = newRoster();
    roster.observe(40);
    expect(roster.mint({ principal: "alice", individuates: true }).member).toBe(41);
  });

  it("is never moved backwards by observing a lower id", () => {
    const roster = newRoster();
    roster.observe(40);
    roster.observe(3);
    expect(roster.mint({ principal: "alice", individuates: true }).member).toBe(41);
  });

  it("gives every member a distinct tiebreak", () => {
    // §9 binds `tiebreak` to the `wid` uniqueness rule by reference: unique
    // without coordination, and NOT derived from anything two forks compute
    // alike. Two members sharing one would leave an exact rank tie unbroken.
    const roster = newRoster();
    const drawn = [roster.get(0)!.tiebreak];
    for (let i = 0; i < 5; i++) drawn.push(roster.mint({ principal: `p${i}`, individuates: true }).tiebreak);
    expect(new Set(drawn).size).toBe(drawn.length);
  });

  it("treats one principal attached twice as two members", () => {
    // §2: "one MEMBER per attachment — a principal attached twice is two
    // members". §5 leans on it: one person's two shells cannot corrupt one
    // object, because the second gets LEASE_HELD naming its own sibling.
    const roster = newRoster();
    const first = roster.mint({ principal: "alice", individuates: true });
    const second = roster.mint({ principal: "alice", individuates: true });
    expect(first.member).not.toBe(second.member);
    expect(roster.entries().filter((e) => e.principal === "alice")).toHaveLength(2);
  });

  it("carries an optional tag through, and omits it when absent", () => {
    // §9: "`tag?` is an OPTIONAL short display label … presentation only,
    // never an identity, never compared, and never load-bearing".
    const roster = newRoster();
    expect(roster.mint({ principal: "alice", individuates: true, tag: "Alice" }).tag).toBe("Alice");
    expect("tag" in roster.mint({ principal: "bob", individuates: true })).toBe(false);
  });
});

describe("generations (#124)", () => {
  it("gives a fresh attach a generation, and a resume a NEW one", () => {
    // §9: `gen` is "incremented on every fresh attach and on every successful
    // resume". It exists so `presence/leave` can be scoped to a transport
    // generation, and a rule telling a client to compare a generation is
    // inert unless some message delivers one.
    const roster = newRoster();
    const alice = roster.mint({ principal: "alice", individuates: true });
    const resumed = roster.restore(alice);
    expect(resumed.gen).toBeGreaterThan(alice.gen);
    expect(resumed.member).toBe(alice.member);
  });

  it("keeps the member id and the tiebreak across a generation bump", () => {
    // "`gen` is NOT the lease holder and not an identity: leases are held by
    // the MEMBER (§5), which is what makes a resumed member keep its own
    // lease." A tiebreak that moved would change the member's standing in an
    // election because its transport blipped.
    const roster = newRoster();
    const alice = roster.mint({ principal: "alice", individuates: true });
    const resumed = roster.restore(alice);
    expect(resumed.member).toBe(alice.member);
    expect(resumed.tiebreak).toBe(alice.tiebreak);
    expect(resumed.principal).toBe(alice.principal);
  });

  it("re-seats a member a leave had removed, above the generation that left", () => {
    // The case the resume path exists for: a peer whose transport dropped was
    // removed from every replica's roster, and §6 still requires it to come
    // back "with its member id, rank, and presence continuity". The new
    // generation must be higher than the departed one, or the in-flight
    // `presence/leave` would match the fresh attachment and drop it again.
    const roster = newRoster();
    const alice = roster.mint({ principal: "alice", individuates: true });
    roster.remove(alice.member);
    expect(roster.get(alice.member)).toBeUndefined();
    const back = roster.restore(alice);
    expect(back.member).toBe(alice.member);
    expect(back.tiebreak).toBe(alice.tiebreak);
    expect(back.gen).toBeGreaterThan(alice.gen);
    expect(roster.get(alice.member)).toEqual(back);
  });
});

describe("live membership, and the ceiling (#124)", () => {
  it("removes an entry on leave, so the ceiling bounds concurrency not churn", () => {
    const roster = newRoster();
    const alice = roster.mint({ principal: "alice", individuates: true });
    expect(roster.size()).toBe(2); // the creator and alice
    expect(roster.remove(alice.member)).toEqual(alice);
    expect(roster.get(alice.member)).toBeUndefined();
    expect(roster.size()).toBe(1);
  });

  it("reports a full roster at the documented ceiling, counting member 0", () => {
    // §7: "roster cap per session (proposed 64; SESSION_FULL)". Member 0 is a
    // member, so it occupies a seat: counting from the attachers would let 65
    // participants into a session bounded at 64.
    const roster = newRoster();
    expect(ROSTER_CAP).toBe(64);
    while (roster.size() < ROSTER_CAP) roster.mint({ principal: "p", individuates: false });
    expect(roster.isFull()).toBe(true);
    expect(roster.size()).toBe(ROSTER_CAP);
  });

  it("is not full one below the ceiling, and makes room again when someone leaves", () => {
    const roster = newRoster();
    while (roster.size() < ROSTER_CAP - 1) roster.mint({ principal: "p", individuates: false });
    expect(roster.isFull()).toBe(false);
    const last = roster.mint({ principal: "p", individuates: false });
    expect(roster.isFull()).toBe(true);
    roster.remove(last.member);
    expect(roster.isFull()).toBe(false);
  });

  it("hands out entries that cannot be edited from outside", () => {
    // The roster IS the replicated validation state (§6): a member claim is
    // checked against it. A caller that could mutate an entry in place could
    // change the principal a claim is checked against.
    const roster = newRoster();
    const alice = roster.mint({ principal: "alice", individuates: true });
    expect(Object.isFrozen(alice)).toBe(true);
    expect(Object.isFrozen(roster.entries())).toBe(true);
  });

  it("orders entries by member id, so two replicas ship the same roster", () => {
    const roster = newRoster();
    const a = roster.mint({ principal: "a", individuates: true });
    const b = roster.mint({ principal: "b", individuates: true });
    roster.remove(a.member);
    const c = roster.mint({ principal: "c", individuates: true });
    expect(roster.entries().map((e) => e.member)).toEqual([0, b.member, c.member]);
  });
});
