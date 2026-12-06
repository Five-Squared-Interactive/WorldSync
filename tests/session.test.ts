// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The session: hello, welcome, deny, bye, and who is in the room.
 *
 * This is §10.1's diagram made executable, plus the parts of §6 and §7 that
 * the diagram does not draw. The exchange, verbatim from §10.1:
 *
 *   C->>A: session/hello { v:3, channels, credential, resume? }
 *   alt verified and compatible
 *     A-->>C: session/welcome { session, member, gen, tiebreak, epoch,
 *                               world_seq, channels, roster, snapshot_from, resume }
 *     A-->>C: presence/join { member, gen, tiebreak, principal, individuates }
 *             (broadcast to all, including the joiner)
 *   else no shared version   -> session/deny { code: UNSUPPORTED_VERSION, versions }
 *   else credential missing  -> session/deny { code: UNAUTHENTICATED }
 *   else roster at ceiling   -> session/deny { code: SESSION_FULL }
 *   else stale resume token  -> session/deny { code: RESUME_EXPIRED }
 *   end
 *
 * **The evaluation order is §7's, not the diagram's.** §7 states the hello
 * path as a sequence — "verify credential or resume token → roster lookup →
 * individuation decision → charge the hello → mint or restore, and welcome" —
 * while §10.1's `alt` ladder lists SESSION_FULL before RESUME_EXPIRED. A
 * mermaid `alt` is a set of alternatives, not an evaluation order, and only
 * one of the two is written as a path, so the path governs. It also gives the
 * better behaviour: a valid resume restores a member that is already known,
 * and refusing it for a full roster would strand a peer whose transport
 * blipped behind newcomers who took its seat.
 *
 * `send` addresses an ATTACHMENT, not a member. §9 is explicit for the case
 * that proves it: `session/bye { superseded }` is "sent ON the evicted
 * attachment's own connection, which is what identifies it — it names no
 * member or `gen` because it needs none". Before a welcome there is no member
 * to address, and after an eviction there are two attachments for one member.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type Envelope } from "../src/codec.js";
import type { Effect, SendEffect } from "../src/effects.js";
import type { HostCapabilities, VerifiedPrincipal } from "../src/host.js";
import { createLeaseTable } from "../src/leaseTable.js";
import { createSession, type Session } from "../src/session.js";

/** A host stand-in: a clock that only moves when a test moves it, and countable nonces. */
function fakeHost(individuates = true) {
  let clock = 1_000;
  let n = 0;
  const capabilities: HostCapabilities = { now: () => clock, nonce: () => `x${(n += 1)}` };
  return {
    capabilities,
    verifyPrincipal: (credential: unknown): VerifiedPrincipal | null =>
      typeof credential === "string" && credential.length > 0
        ? { principal: individuates ? credential : "everyone", individuates }
        : null,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const session = (over: Partial<Parameters<typeof createSession>[0]> = {}): Session =>
  createSession({
    session: "s-1",
    epoch: 4,
    worldSeq: 77,
    snapshotFrom: "ops",
    creator: { principal: "creator", individuates: true },
    host: fakeHost(),
    ...over,
  });

const hello = (over: Record<string, unknown> = {}) => ({
  v: PROTOCOL_VERSION,
  channels: ["ops", "state"],
  credential: "alice",
  ...over,
});

const sent = (effects: readonly Effect[]): SendEffect[] => effects.filter((e): e is SendEffect => e.kind === "send");
const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const types = (effects: readonly Effect[]) => frames(effects).map((f) => f.type);
const bodyOf = (effects: readonly Effect[], type: string) =>
  frames(effects).find((f) => f.type === type)?.body as Record<string, unknown>;

describe("a welcome, and what rides in it (#124)", () => {
  it("answers a good hello with a welcome to the attachment and a join to everyone", () => {
    const s = session();
    const out = s.hello("conn-a", hello());
    expect(types(out)).toEqual(["session/welcome", "presence/join"]);

    // The welcome is private: it carries this attachment's resume token.
    expect(out[0]!.kind).toBe("send");
    expect(sent(out)[0]!.to).toBe("conn-a");
    // The join is not: §10.1 says "broadcast to all, including the joiner".
    expect(out[1]!.kind).toBe("publish");
  });

  it("ships every field §9 names in the welcome, and no other", () => {
    const s = session();
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    expect(Object.keys(welcome).sort()).toEqual(
      [
        "channels",
        "epoch",
        "gen",
        "member",
        "resume",
        "roster",
        "session",
        "snapshot_from",
        "tiebreak",
        "world_seq",
      ].sort(),
    );
    expect(welcome["session"]).toBe("s-1");
    expect(welcome["epoch"]).toBe(4);
    expect(welcome["world_seq"]).toBe(77);
    expect(welcome["snapshot_from"]).toBe("ops");
    expect(welcome["member"]).toBe(1); // the creator is member 0
  });

  it("ships a roster whose entries are exactly a presence/join body", () => {
    // §9's declared shape identity: `session/welcome.roster` IS
    // `presence/join` — "one roster entry, two carriers". Two declarations of
    // one shape is the drift the identity rule exists to stop, so the test
    // compares them field for field rather than trusting the types.
    const s = session();
    const out = s.hello("conn-a", hello());
    const welcome = bodyOf(out, "session/welcome");
    const join = bodyOf(out, "presence/join");
    const roster = welcome["roster"] as Record<string, unknown>[];
    const mine = roster.find((e) => e["member"] === 1)!;
    expect(mine).toEqual(join);
  });

  it("puts member 0 in the roster the very first attacher receives", () => {
    const s = session();
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const roster = welcome["roster"] as Record<string, unknown>[];
    expect(roster.map((e) => e["member"])).toEqual([0, 1]);
  });

  it("echoes the negotiated channels, degraded included", () => {
    const s = session();
    expect(bodyOf(s.hello("conn-a", hello({ channels: ["ops"] })), "session/welcome")["channels"]).toEqual(["ops"]);
    expect(bodyOf(s.hello("conn-b", hello()), "session/welcome")["channels"]).toEqual(["ops", "state"]);
  });

  it("mints a different member, gen and tiebreak for a second attachment of one principal", () => {
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const second = bodyOf(s.hello("conn-b", hello()), "session/welcome");
    expect(second["member"]).not.toBe(first["member"]);
    expect(second["tiebreak"]).not.toBe(first["tiebreak"]);
    expect(second["resume"]).not.toBe(first["resume"]);
  });
});

describe("the four denies, in §7's order (#124)", () => {
  it("refuses an unspoken version and names its own", () => {
    const out = session().hello("conn-a", hello({ v: 2 }));
    expect(types(out)).toEqual(["session/deny"]);
    expect(bodyOf(out, "session/deny")).toEqual({ code: "UNSUPPORTED_VERSION", versions: [PROTOCOL_VERSION] });
  });

  it("refuses an absent or unverifiable credential", () => {
    for (const credential of [undefined, "", 42]) {
      const out = session().hello("conn-a", hello({ credential }));
      expect(types(out), String(credential)).toEqual(["session/deny"]);
      expect(bodyOf(out, "session/deny")).toEqual({ code: "UNAUTHENTICATED" });
    }
  });

  it("refuses a full roster", () => {
    const s = session();
    for (let i = 0; i < 63; i++) s.hello(`conn-${i}`, hello({ credential: `p${i}` }));
    const out = s.hello("one-too-many", hello());
    expect(bodyOf(out, "session/deny")).toEqual({ code: "SESSION_FULL" });
  });

  it("refuses a resume token it never minted", () => {
    const out = session().hello("conn-a", hello({ resume: "not-a-token" }));
    expect(bodyOf(out, "session/deny")).toEqual({ code: "RESUME_EXPIRED" });
  });

  it("checks the version before the credential, and the credential before the ceiling", () => {
    // A client on the wrong protocol version must not be told its credential
    // is bad, and an unauthenticated attacher must not learn the roster is
    // full — a refusal that leaks occupancy to a party that never proved
    // anything is a refusal that answers a question nobody was entitled to
    // ask.
    const s = session();
    for (let i = 0; i < 63; i++) s.hello(`conn-${i}`, hello({ credential: `p${i}` }));
    expect(bodyOf(s.hello("x", hello({ v: 2, credential: undefined })), "session/deny")["code"]).toBe(
      "UNSUPPORTED_VERSION",
    );
    expect(bodyOf(s.hello("x", hello({ credential: undefined })), "session/deny")["code"]).toBe("UNAUTHENTICATED");
  });

  it("answers a valid resume even when the roster is at its ceiling", () => {
    // §7's path order, and the reason it is the better one: a resume restores
    // a member the session already knows. Refusing it for a full roster would
    // strand a peer whose transport blipped behind the newcomers that took
    // its seat.
    const s = session();
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    s.lost(welcome["member"] as number, welcome["gen"] as number);
    for (let i = 0; i < 63; i++) s.hello(`conn-${i}`, hello({ credential: `p${i}` }));
    const out = s.hello("conn-a2", hello({ resume: welcome["resume"] }));
    expect(types(out)).toEqual(["session/welcome", "presence/join"]);
  });

  it("denies rather than crashing on a hello that is not an object at all", () => {
    for (const body of [null, undefined, 42, "hello", []]) {
      const out = session().hello("conn-a", body as never);
      expect(types(out), String(body)).toEqual(["session/deny"]);
    }
  });

  it("answers an ops-less hello with error/notice, never a deny", () => {
    // The negotiator's INVALID_MESSAGE: `session/deny`'s code set is closed
    // and holds nothing meaning "your channel list is malformed", while
    // INVALID_MESSAGE is defined as exactly that and is "never fatal to the
    // session".
    const out = session().hello("conn-a", hello({ channels: ["state"] }));
    expect(types(out)).toEqual(["error/notice"]);
    expect(bodyOf(out, "error/notice")["code"]).toBe("INVALID_MESSAGE");
  });
});

describe("resume — the same-authority fast path (#124)", () => {
  it("keeps the member and mints a NEW generation", () => {
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const again = bodyOf(s.hello("conn-a2", hello({ resume: first["resume"] })), "session/welcome");
    expect(again["member"]).toBe(first["member"]);
    expect(again["tiebreak"]).toBe(first["tiebreak"]);
    expect(again["gen"]).not.toBe(first["gen"]);
  });

  it("re-broadcasts presence/join, exactly as a fresh join does", () => {
    // §6 spends a paragraph on this: a peer whose transport drops gets a
    // `presence/leave`, every replica drops its entry, and a resume that did
    // not re-announce would leave the authority and the replicas disagreeing
    // — invisible until an election, where an honest participant is denied.
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    s.lost(first["member"] as number, first["gen"] as number);
    const out = s.hello("conn-a2", hello({ resume: first["resume"] }));
    expect(types(out)).toEqual(["session/welcome", "presence/join"]);
    expect(bodyOf(out, "presence/join")["member"]).toBe(first["member"]);
  });

  it("voids every resume token on an epoch bump", () => {
    // §6: tokens "are authority-local state and are voided by every epoch
    // bump — a claimant cannot validate a dead authority's tokens and answers
    // them RESUME_EXPIRED".
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    s.bumpEpoch(5);
    const out = s.hello("conn-a2", hello({ resume: first["resume"] }));
    expect(bodyOf(out, "session/deny")).toEqual({ code: "RESUME_EXPIRED" });
  });

  it("will not let one token be spent twice", () => {
    // A token that survived its own use would let a copy of it attach as the
    // same member from somewhere else, which is the eviction loop §9 warns
    // about wearing a different hat.
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    s.hello("conn-a2", hello({ resume: first["resume"] }));
    expect(bodyOf(s.hello("conn-a3", hello({ resume: first["resume"] })), "session/deny")["code"]).toBe(
      "RESUME_EXPIRED",
    );
  });

  it("voids a member's previous token whenever that member is RE-SEATED, by any path", () => {
    // The hole a review found, and it is a hijack rather than untidiness.
    // Every successful hello mints a token. If re-seating a member by the
    // CLAIM path left the earlier token live, two tokens would be outstanding
    // for one member, and replaying the older one later evicts whoever
    // legitimately holds it now — an already-superseded connection taking the
    // session back from the current one.
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const claimed = bodyOf(s.hello("conn-a2", hello({ member: first["member"] })), "session/welcome");

    // The token the claim superseded is dead.
    expect(bodyOf(s.hello("conn-evil", hello({ resume: first["resume"] })), "session/deny")).toEqual({
      code: "RESUME_EXPIRED",
    });
    // And the one the claim minted still works.
    expect(types(s.hello("conn-a3", hello({ resume: claimed["resume"] })))).toContain("session/welcome");
  });

  it("leaves no stale token behind after a chain of re-seats", () => {
    // Three welcomes for one member: only the newest token may open a door.
    const s = session();
    const a = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const b = bodyOf(s.hello("conn-b", hello({ resume: a["resume"] })), "session/welcome");
    const c = bodyOf(s.hello("conn-c", hello({ member: b["member"] })), "session/welcome");
    for (const dead of [a["resume"], b["resume"]]) {
      expect(bodyOf(s.hello("conn-x", hello({ resume: dead })), "session/deny")).toEqual({ code: "RESUME_EXPIRED" });
    }
    expect(types(s.hello("conn-d", hello({ resume: c["resume"] })))).toContain("session/welcome");
  });

  it("keeps the token of a member a liveness verdict removed, which is what the fast path is FOR", () => {
    // The other direction of the same rule. §6: a peer whose transport drops
    // is removed from every roster, "and if it then returns on the
    // same-authority `resume` fast path it keeps its member and rank". Voiding
    // on departure would close the one path the token exists to open.
    const s = session();
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    s.lost(welcome["member"] as number, welcome["gen"] as number);
    expect(types(s.hello("conn-a2", hello({ resume: welcome["resume"] })))).toEqual([
      "session/welcome",
      "presence/join",
    ]);
  });

  it("evicts the older attachment when a resume lands on a live one", () => {
    // §9: the eviction is `session/bye { reason: "superseded" }` sent ON the
    // evicted attachment's own connection, "which is what identifies it — it
    // names no member or gen because it needs none".
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const out = s.hello("conn-a2", hello({ resume: first["resume"] }));
    expect(types(out)).toEqual(["session/bye", "session/welcome", "presence/join"]);
    const bye = sent(out).find((e) => e.frame.type === "session/bye")!;
    expect(bye.to).toBe("conn-a");
    expect(bye.frame.body).toEqual({ reason: "superseded" });
  });
});

describe("the member claim, after an election (#124)", () => {
  it("honours a claim whose roster principal and individuation bit match", () => {
    // §6: the claimant "re-verifies the credential and checks the principal
    // matches its replicated roster's entry for that member … A member found
    // in the claimant's roster keeps its id and rank." The older attachment
    // is still live here, so the claim also evicts it — "the newest holder of
    // the credential wins".
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const out = s.hello("conn-a2", hello({ member: first["member"] }));
    expect(types(out)).toEqual(["session/bye", "session/welcome", "presence/join"]);
    expect(bodyOf(out, "session/welcome")["member"]).toBe(first["member"]);
    expect(bodyOf(out, "session/welcome")["gen"]).not.toBe(first["gen"]);
  });

  it("honours a claim for a member whose transport already died", () => {
    // The post-election case with no eviction to do: the member was marked
    // lost and every replica dropped it, and §6 still requires the claim to
    // restore "its member id, rank, and presence continuity".
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    s.lost(first["member"] as number, first["gen"] as number);
    const out = s.hello("conn-a2", hello({ member: first["member"] }));
    expect(types(out)).toEqual(["session/welcome", "presence/join"]);
    expect(bodyOf(out, "session/welcome")["member"]).toBe(first["member"]);
  });

  it("DENIES a claim on another principal's member, never downgrading it to a fresh join", () => {
    // §6: "a mismatch … is DENIED (session/deny FORBIDDEN), never silently
    // downgraded to a fresh join (an explicit refusal beats a mystery rank
    // change)".
    const s = session();
    const alice = bodyOf(s.hello("conn-a", hello({ credential: "alice" })), "session/welcome");
    const out = s.hello("conn-b", hello({ credential: "mallory", member: alice["member"] }));
    expect(bodyOf(out, "session/deny")).toEqual({ code: "FORBIDDEN" });
  });

  it("IGNORES the claim entirely where the credential does not individuate", () => {
    // §6: "Where the credential does not individuate … a hello's `member`
    // field is IGNORED: the attacher joins fresh — new member, new rank — and
    // no eviction occurs. The claim is a request the authority may decline,
    // never an assertion it must believe." Honouring it would let any bearer
    // of a shared capability evict any other.
    const s = session({ host: fakeHost(false) });
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const out = s.hello("conn-b", hello({ member: first["member"] }));
    expect(types(out)).toEqual(["session/welcome", "presence/join"]);
    expect(bodyOf(out, "session/welcome")["member"]).not.toBe(first["member"]);
  });

  it("denies a claim on a member the roster does not hold", () => {
    expect(bodyOf(session().hello("conn-a", hello({ member: 99 })), "session/deny")).toEqual({ code: "FORBIDDEN" });
  });
});

describe("leaving, and being lost (#124)", () => {
  it("turns a graceful bye into one presence/leave, reason 'bye'", () => {
    // The two-step is never written as one exchange in any document — §9
    // gives `session/bye` as either-direction and `presence/leave` as "the
    // ONE departure signal", and §6 says a leave removes the entry. This
    // composition is the only reading consistent with both.
    const s = session();
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const out = s.bye("conn-a", { reason: "leaving" });
    expect(types(out)).toEqual(["presence/leave"]);
    expect(bodyOf(out, "presence/leave")).toEqual({
      member: welcome["member"],
      gen: welcome["gen"],
      reason: "bye",
    });
    expect(s.roster().map((e) => e.member)).toEqual([0]);
  });

  it("turns a liveness verdict into a presence/leave, reason 'lost'", () => {
    // §3.3: loss detection is the transport binding's verdict, never
    // ops-channel silence — "the protocol defines no heartbeat message at
    // all". The engine is told; it does not listen.
    const s = session();
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    const out = s.lost(welcome["member"] as number, welcome["gen"] as number);
    expect(bodyOf(out, "presence/leave")).toEqual({
      member: welcome["member"],
      gen: welcome["gen"],
      reason: "lost",
    });
  });

  it("DISCARDS a liveness verdict whose generation is not current", () => {
    // §9, stated as a MUST, and the scenario it is written against: "a
    // liveness verdict can land AFTER the same member has resumed (a silent
    // socket death with a 15 s ICE-consent timer, resumed in 2 s), and an
    // unscoped leave would then drop a live participant from every roster".
    const s = session();
    const first = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    s.hello("conn-a2", hello({ resume: first["resume"] })); // resumed: new gen
    const out = s.lost(first["member"] as number, first["gen"] as number);
    expect(out).toEqual([]);
    expect(s.roster().map((e) => e.member)).toContain(first["member"]);
  });

  it("says nothing for a bye on an attachment it does not know", () => {
    expect(session().bye("never-seen", { reason: "leaving" })).toEqual([]);
  });

  it("releases the departed member's leases rather than letting them pin objects", () => {
    // Not a documented rule: §5 says expiry and epoch bumps lapse leases and
    // is silent on departure. The lease table already carries the judgement
    // ("A member left; its leases must not pin objects until their TTLs run
    // out") and this wires it. No `lease/lapsed` is broadcast — the design
    // ties that message to the sweep, and says correctness never depends on
    // it.
    const leases = createLeaseTable({ now: () => 1_000 });
    const s = session({ leases });
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    leases.take({ path: "entities/table-1", holder: String(welcome["member"]) });
    expect(leases.holderOf("entities/table-1")).toBe(String(welcome["member"]));
    const out = s.bye("conn-a", { reason: "leaving" });
    expect(leases.holderOf("entities/table-1")).toBeUndefined();
    expect(types(out)).toEqual(["presence/leave"]);
  });

  it("lapses every lease on an epoch bump", () => {
    // §5: "an authority restart or epoch bump lapses all leases (clients
    // re-take; their entitlement is what persists)".
    const leases = createLeaseTable({ now: () => 1_000 });
    const s = session({ leases });
    const welcome = bodyOf(s.hello("conn-a", hello()), "session/welcome");
    leases.take({ path: "entities/table-1", holder: String(welcome["member"]) });
    s.bumpEpoch(5);
    expect(leases.size()).toBe(0);
  });

  it("carries the new epoch into the next welcome", () => {
    const s = session();
    s.bumpEpoch(5);
    expect(bodyOf(s.hello("conn-a", hello()), "session/welcome")["epoch"]).toBe(5);
  });

  it("refuses an epoch that does not move forward", () => {
    // §6: "`seq` never resets" and ordering is lexicographic `(epoch, seq)`.
    // An epoch that went backwards would make a dead fork's frames sort above
    // the live chain's.
    const s = session();
    expect(() => s.bumpEpoch(4)).toThrow(/epoch/i);
    expect(() => s.bumpEpoch(3)).toThrow(/epoch/i);
  });
});

describe("determinism — #124's enumerated test 2", () => {
  const script = (s: Session): Effect[] => {
    const out: Effect[] = [];
    out.push(...s.hello("conn-a", hello({ credential: "alice" })));
    out.push(...s.hello("conn-b", hello({ credential: "bob", channels: ["ops"] })));
    out.push(...s.hello("conn-c", hello({ credential: undefined })));
    const alice = bodyOf(out, "session/welcome");
    out.push(...s.hello("conn-a2", hello({ credential: "alice", resume: alice["resume"] })));
    out.push(...s.bye("conn-b", { reason: "leaving" }));
    out.push(...s.lost(1, 0));
    out.push(...s.bumpEpoch(5));
    return out;
  };

  it("produces byte-identical effect traces across two runs", () => {
    // The point of the injected clock and the injected nonce. An engine that
    // reached for Date.now() or Math.random() would pass every other test in
    // this file and fail this one, which is why it exists.
    const first = JSON.stringify(script(session()), null, 1);
    const second = JSON.stringify(script(session()), null, 1);
    expect(second).toBe(first);
  });

  it("produces a trace worth comparing, rather than an empty one", () => {
    // A determinism test over no effects passes forever.
    const trace = script(session());
    expect(trace.length).toBeGreaterThan(8);
    expect(new Set(types(trace)).size).toBeGreaterThan(3);
  });
});
