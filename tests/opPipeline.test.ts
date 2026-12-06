// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The op pipeline: validate → order → broadcast.
 *
 * §2: it "assigns `seq`; the deterministic relay; consults `lease-table` and
 * the authorizer seam before ordering".
 *
 * §7 freezes the order and says why the shape matters: "**Validation order is
 * fixed:** decode/size → **rate** → version → principal → grammar → grant →
 * lease → order. Cheapest first, stateful last; a malformed frame never
 * touches state (`INVALID_MESSAGE`). **The rate step is second, and it was
 * missing entirely** — this order is frozen and exhaustive, so an implementer
 * following it had nowhere to consult a bucket and a conforming authority
 * never rate-limited at all."
 *
 * §10.2 gives the exchange:
 *
 *   S->>A: op/submit { rid, path, intent, if_match?, if_absent?, if_tombstone? }
 *   alt validation, grant, lease, order all pass
 *     A-->>S: op/accept { rid, seq, wid }
 *     A-->>P: op/apply { epoch, seq, path, intent, wid }
 *   else rejected
 *     A-->>S: op/reject { rid, code }
 *   end
 *
 * Two structural claims this file is written to hold:
 *
 * **"No path exists where a write succeeds against a live foreign lease"**
 * (§5), "structurally: the op-pipeline is the only entrance to persistence,
 * and it consults the one table". Expiry is evaluated INSIDE authorization,
 * from one clock sample per operation, and the sweep is a broadcast rather
 * than the enforcement.
 *
 * **Persist strictly precedes publish** (§9), which is why `storeOp` is the
 * first effect and not the last, and why the `wid` the accept carries exists
 * by then: it is "MINTED BY WHOEVER COMMITS THE WRITE … at persist".
 */
import { describe, expect, it } from "vitest";
import type { Envelope } from "../src/codec.js";
import type { Effect, SendEffect, StoreOpEffect } from "../src/effects.js";
import type { HostCapabilities } from "../src/host.js";
import { createLeaseTable, type LeaseTable } from "../src/leaseTable.js";
import type { Floor, PathState } from "../src/preconditions.js";
import { OPS_BURST, OPS_REFILL_PER_SECOND, createOpPipeline, type OpPipeline } from "../src/opPipeline.js";
import type { RuntimeSeam } from "../src/runtime.js";

const ALICE = 1;
const BOB = 2;

function harness(over: { paths?: Record<string, PathState>; floor?: Floor; deny?: string[]; readOnly?: boolean } = {}) {
  let clock = 1_000_000;
  let n = 0;
  const capabilities: HostCapabilities = { now: () => clock, nonce: () => `w${(n += 1)}` };
  const paths = over.paths ?? {};
  let grantChecks = 0;
  const runtime: RuntimeSeam = {
    can: (_principal, path) => {
      grantChecks += 1;
      return !(over.deny ?? []).includes(path);
    },
    readPath: (path) => paths[path] ?? { state: "absent", seq: 0 },
    retentionFloor: () => over.floor ?? 40,
  };
  const leases: LeaseTable = createLeaseTable({ now: () => clock });
  const pipeline: OpPipeline = createOpPipeline({
    epoch: 4,
    worldSeq: 100,
    host: { capabilities },
    runtime,
    leases,
    ...(over.readOnly === undefined ? {} : { readOnly: over.readOnly }),
  });
  return {
    pipeline,
    leases,
    advance: (ms: number) => {
      clock += ms;
    },
    grantChecks: () => grantChecks,
  };
}

const submit = (p: OpPipeline, member: number, over: Record<string, unknown> = {}) =>
  p.submit(member, `principal-${member}`, { rid: "r1", path: "entities/table-1", intent: { set: 1 }, ...over });

const frames = (effects: readonly Effect[]): Envelope[] =>
  effects.map((e) => ("frame" in e ? e.frame : undefined)).filter((f): f is Envelope => f !== undefined);
const types = (effects: readonly Effect[]) => effects.map((e) => (e.kind === "storeOp" ? "storeOp" : e.frame.type));
const bodyOf = (effects: readonly Effect[], type: string) =>
  frames(effects).find((f) => f.type === type)?.body as Record<string, unknown>;
const stored = (effects: readonly Effect[]) => effects.find((e): e is StoreOpEffect => e.kind === "storeOp");
const sentTo = (effects: readonly Effect[]) => effects.filter((e): e is SendEffect => e.kind === "send").map((e) => e.to);

describe("an accepted op (#124)", () => {
  it("persists, acks the submitter, then broadcasts — in that order", () => {
    // "persist strictly precedes publish" (§9). The accept sits between them
    // because the `wid` it carries is minted at persist, by the committer.
    const h = harness();
    const out = submit(h.pipeline, ALICE);
    expect(types(out)).toEqual(["storeOp", "op/accept", "op/apply"]);
  });

  it("acks privately and applies publicly", () => {
    const out = submit(harness().pipeline, ALICE);
    expect(sentTo(out)).toEqual([String(ALICE)]);
    expect(out.filter((e) => e.kind === "publish")).toHaveLength(1);
  });

  it("carries exactly §9's fields in the accept and the apply", () => {
    const out = submit(harness().pipeline, ALICE);
    const accept = bodyOf(out, "op/accept");
    const apply = bodyOf(out, "op/apply");
    expect(Object.keys(accept).sort()).toEqual(["rid", "seq", "wid"]);
    expect(Object.keys(apply).sort()).toEqual(["epoch", "intent", "path", "seq", "wid"]);
    expect(accept["seq"]).toBe(apply["seq"]);
    expect(accept["wid"]).toBe(apply["wid"]);
    expect(apply["epoch"]).toBe(4);
  });

  it("never puts the submitter's rid on the broadcast", () => {
    // §9: "The submitter's `rid` deliberately does NOT ride here — it is a
    // client-local correlator with no meaning to anyone else", and ops stay
    // unattributable on the wire, which is why no `member` rides either.
    const apply = bodyOf(submit(harness().pipeline, ALICE), "op/apply");
    expect("rid" in apply).toBe(false);
    expect("member" in apply).toBe(false);
  });

  it("stores the same record it broadcasts", () => {
    const out = submit(harness().pipeline, ALICE);
    expect(stored(out)!.record).toEqual(bodyOf(out, "op/apply"));
  });
});

describe("ordering — one counter, arrival order, no gaps for refusals (#124)", () => {
  it("assigns the next seq to each accepted op", () => {
    // §8: "identity of an op IS its `seq` — the authority's ordering is the
    // name". One counter per session, never per sender: no per-sender
    // sequence number exists anywhere in the grammar.
    const h = harness();
    expect(bodyOf(submit(h.pipeline, ALICE), "op/accept")["seq"]).toBe(101);
    expect(bodyOf(submit(h.pipeline, BOB), "op/accept")["seq"]).toBe(102);
    expect(bodyOf(submit(h.pipeline, ALICE), "op/accept")["seq"]).toBe(103);
  });

  it("does not burn a seq on a refused op", () => {
    // A gap in the sequence is what tells a client to re-fetch its snapshot
    // (§6's gap rule). Numbering a rejection would manufacture one and send
    // every participant back for a snapshot that changed nothing.
    const h = harness({ deny: ["forbidden/path"] });
    submit(h.pipeline, ALICE);
    submit(h.pipeline, ALICE, { path: "forbidden/path" });
    expect(bodyOf(submit(h.pipeline, ALICE), "op/accept")["seq"]).toBe(102);
  });

  it("continues from the seq it was given, because seq never resets", () => {
    // §6: "`seq` never resets: a claimant continues from its claimed
    // `last_seq`, so `(epoch, seq)` stays monotone".
    const h = harness();
    expect(h.pipeline.worldSeq()).toBe(100);
    submit(h.pipeline, ALICE);
    expect(h.pipeline.worldSeq()).toBe(101);
  });

  it("mints a distinct wid per write, not derived from position", () => {
    // §9: the wid "MUST NOT be derived from `(epoch, seq)`, which is exactly
    // the quantity that collides across same-epoch forks". Two forks at the
    // same seq must not produce the same write id.
    const h = harness();
    const wids = [1, 2, 3].map(() => bodyOf(submit(h.pipeline, ALICE), "op/accept")["wid"]);
    expect(new Set(wids).size).toBe(3);
    for (const wid of wids) expect(String(wid)).not.toMatch(/^4[:-]?10[123]$/);
  });
});

describe("the fixed validation order (#124)", () => {
  it("refuses a malformed submission without touching state", () => {
    const h = harness();
    for (const body of [{ rid: "r1" }, { path: "p" }, { rid: 7, path: "p" }, { rid: "r1", path: 7 }]) {
      const out = h.pipeline.submit(ALICE, "principal-1", body as Record<string, unknown>);
      expect(types(out), JSON.stringify(body)).toEqual(["op/reject"]);
      expect(bodyOf(out, "op/reject")["code"]).toBe("INVALID_MESSAGE");
    }
    // Nothing was ordered, so the counter has not moved.
    expect(h.pipeline.worldSeq()).toBe(100);
  });

  it("refuses two preconditions as INVALID_MESSAGE", () => {
    const out = submit(harness().pipeline, ALICE, { if_match: 7, if_absent: 40 });
    expect(bodyOf(out, "op/reject")["code"]).toBe("INVALID_MESSAGE");
  });

  it("refuses an op the grant table denies", () => {
    const out = submit(harness({ deny: ["entities/table-1"] }).pipeline, ALICE);
    expect(bodyOf(out, "op/reject")).toEqual({ rid: "r1", code: "FORBIDDEN" });
  });

  it("charges the rate bucket BEFORE consulting the grant table", () => {
    // §7 puts rate second, and the reason is the member is known "the moment
    // the frame arrives, before anything is parsed beyond its size". A
    // flooding member must not be able to drive the authorizer.
    const h = harness();
    // Drain the bucket, then prove the refusal costs no authorizer call.
    for (let i = 0; i < OPS_BURST; i++) submit(h.pipeline, ALICE);
    const before = h.grantChecks();
    const out = submit(h.pipeline, ALICE);
    expect(bodyOf(out, "op/reject")["code"]).toBe("RATE_LIMITED");
    expect(h.grantChecks()).toBe(before);
  });
});

describe("leases — the one table, consulted inside authorization (#124)", () => {
  it("refuses a write against a LIVE FOREIGN lease, naming the holder and the expiry", () => {
    // §5: "No path exists where a write succeeds against a live foreign
    // lease, structurally: the op-pipeline is the only entrance to
    // persistence, and it consults the one table."
    const h = harness();
    h.leases.take({ path: "entities/table-1", holder: String(BOB) });
    const out = submit(h.pipeline, ALICE);
    const reject = bodyOf(out, "op/reject");
    expect(reject["code"]).toBe("LEASE_HELD");
    expect(reject["holder"]).toBe(String(BOB));
    expect(typeof reject["expires_at"]).toBe("number");
  });

  it("lets the HOLDER write to its own leased path", () => {
    // "own holder → proceed". Arbitration exists to keep others out, not to
    // stop the holder working.
    const h = harness();
    h.leases.take({ path: "entities/table-1", holder: String(ALICE) });
    expect(types(submit(h.pipeline, ALICE))).toEqual(["storeOp", "op/accept", "op/apply"]);
  });

  it("lets anyone write once the lease has LAPSED, without waiting for a sweep", () => {
    // "expiry is evaluated inside authorization — the pipeline samples the
    // injected clock once per operation … A host timer additionally sweeps
    // expired records to broadcast `lease/lapsed`, but correctness never
    // depends on the sweep — the lazy check is authoritative."
    const h = harness();
    h.leases.take({ path: "entities/table-1", holder: String(BOB), ttlMs: 30_000 });
    expect(bodyOf(submit(h.pipeline, ALICE), "op/reject")["code"]).toBe("LEASE_HELD");
    h.advance(30_001);
    expect(types(submit(h.pipeline, ALICE))).toEqual(["storeOp", "op/accept", "op/apply"]);
  });

  it("does not leak path state to a principal with no grant", () => {
    // The same argument this file already makes for putting the lease after
    // the grant. A CONFLICT body
    // carries `actual_state`, `actual_seq` and the authority's retention
    // floor — whether the path is live, tombstoned or absent, and where its
    // seq sits. Evaluating the assertion before the grant hands all of that
    // to a principal `can()` would refuse, which is an oracle for an entity
    // it may not read.
    const h = harness({
      deny: ["entities/table-1"],
      paths: { "entities/table-1": { state: "tombstone", seq: 9 } },
    });
    const out = submit(h.pipeline, ALICE, { if_match: 7 });
    const reject = bodyOf(out, "op/reject");
    expect(reject["code"]).toBe("FORBIDDEN");
    expect("conflict" in reject).toBe(false);
  });

  it("still refuses a MALFORMED precondition before the grant, because grammar precedes it", () => {
    // §7: "a malformed frame never touches state (INVALID_MESSAGE)". The
    // shape rule — at most one precondition, each well typed — reads no state
    // and so belongs at the grammar step, ahead of the grant. Only the
    // comparison against the path moves after it.
    const h = harness({ deny: ["entities/table-1"] });
    const out = submit(h.pipeline, ALICE, { if_match: 7, if_absent: 40 });
    expect(bodyOf(out, "op/reject")["code"]).toBe("INVALID_MESSAGE");
  });

  it("answers LEASE_HELD rather than CONFLICT when both would apply", () => {
    // Cheapest first, and the more fundamental refusal first: while a foreign
    // lease holds the path the client cannot write whatever it asserted, and
    // the holder is the actionable fact. The lease is an in-memory read; the
    // path state may be a store read.
    const h = harness({ paths: { "entities/table-1": { state: "live", seq: 9 } } });
    h.leases.take({ path: "entities/table-1", holder: String(BOB) });
    const out = submit(h.pipeline, ALICE, { if_match: 7 });
    expect(bodyOf(out, "op/reject")["code"]).toBe("LEASE_HELD");
  });

  it("checks the lease AFTER the grant, per the fixed order", () => {
    // A principal with no grant is refused FORBIDDEN whether or not someone
    // else holds the path: telling it LEASE_HELD would answer a question
    // about occupancy to a party with no entitlement to write at all.
    const h = harness({ deny: ["entities/table-1"] });
    h.leases.take({ path: "entities/table-1", holder: String(BOB) });
    expect(bodyOf(submit(h.pipeline, ALICE), "op/reject")["code"]).toBe("FORBIDDEN");
  });
});

describe("preconditions reach the wire intact (#124)", () => {
  it("refuses a stale if_match with the four-field conflict", () => {
    const h = harness({ paths: { "entities/table-1": { state: "live", seq: 9 } }, floor: 40 });
    const reject = bodyOf(submit(h.pipeline, ALICE, { if_match: 7 }), "op/reject");
    expect(reject["code"]).toBe("CONFLICT");
    expect(reject["conflict"]).toEqual({
      expected_seq: 7,
      actual_seq: 9,
      retention_floor: 40,
      actual_state: "live",
    });
  });

  it("accepts a matching if_match", () => {
    const h = harness({ paths: { "entities/table-1": { state: "live", seq: 7 } } });
    expect(types(submit(h.pipeline, ALICE, { if_match: 7 }))).toEqual(["storeOp", "op/accept", "op/apply"]);
  });

  it("refuses every absence assertion when the authority's floor is the sentinel", () => {
    const h = harness({ floor: "none" });
    const reject = bodyOf(submit(h.pipeline, ALICE, { if_absent: 40 }), "op/reject");
    expect(reject["code"]).toBe("CONFLICT");
    expect((reject["conflict"] as Record<string, unknown>)["retention_floor"]).toBe("none");
  });
});

describe("rate (#124)", () => {
  it("allows the documented burst, then refuses with a retry horizon", () => {
    // §7: "proposed 120 ops burst, 30 ops/s refill … `RATE_LIMITED` names the
    // retry horizon". A refusal that does not say when to come back is a
    // refusal a client can only answer by spinning.
    const h = harness();
    expect(OPS_BURST).toBe(120);
    expect(OPS_REFILL_PER_SECOND).toBe(30);
    for (let i = 0; i < OPS_BURST; i++) {
      expect(types(submit(h.pipeline, ALICE)), `op ${i}`).toContain("op/accept");
    }
    const reject = bodyOf(submit(h.pipeline, ALICE), "op/reject");
    expect(reject["code"]).toBe("RATE_LIMITED");
    expect(typeof reject["detail"]).toBe("string");
    expect(String(reject["detail"])).toMatch(/\d/);
  });

  it("buckets per MEMBER, so one flooder does not starve another", () => {
    // §7 rejected the per-principal key precisely because "under a
    // world-document-named public capability every bearer verifies to one
    // principal, so all participants share one bucket and a single peer at
    // full rate starves every honest one".
    const h = harness();
    for (let i = 0; i < OPS_BURST; i++) submit(h.pipeline, ALICE);
    expect(bodyOf(submit(h.pipeline, ALICE), "op/reject")["code"]).toBe("RATE_LIMITED");
    expect(types(submit(h.pipeline, BOB))).toContain("op/accept");
  });

  it("refills at the documented rate", () => {
    const h = harness();
    for (let i = 0; i < OPS_BURST; i++) submit(h.pipeline, ALICE);
    expect(bodyOf(submit(h.pipeline, ALICE), "op/reject")["code"]).toBe("RATE_LIMITED");
    h.advance(1_000); // one second buys OPS_REFILL_PER_SECOND
    for (let i = 0; i < OPS_REFILL_PER_SECOND; i++) {
      expect(types(submit(h.pipeline, ALICE)), `refilled op ${i}`).toContain("op/accept");
    }
    expect(bodyOf(submit(h.pipeline, ALICE), "op/reject")["code"]).toBe("RATE_LIMITED");
  });

  it("never refills past the burst, however long the session idles", () => {
    const h = harness();
    h.advance(60 * 60 * 1000);
    for (let i = 0; i < OPS_BURST; i++) expect(types(submit(h.pipeline, ALICE)), `op ${i}`).toContain("op/accept");
    expect(bodyOf(submit(h.pipeline, ALICE), "op/reject")["code"]).toBe("RATE_LIMITED");
  });
});

describe("a converted session takes no writes at all (#124)", () => {
  it("answers READ_ONLY before any assertion is evaluated", () => {
    // §9: READ_ONLY "says this session takes no writes at all — it is a
    // CONVERTED session, whose ACL died with the peer-mode authority that
    // held it … `READ_ONLY` answers every re-submission before an assertion
    // is evaluated". Distinct from FORBIDDEN, which invites a retry under
    // another principal, and from NOT_AUTHORITY, which means ask someone else.
    const h = harness({ readOnly: true, paths: { "entities/table-1": { state: "live", seq: 9 } } });
    const out = submit(h.pipeline, ALICE, { if_match: 7 });
    expect(types(out)).toEqual(["op/reject"]);
    const reject = bodyOf(out, "op/reject");
    expect(reject["code"]).toBe("READ_ONLY");
    // Not a CONFLICT: the assertion was never evaluated, so reporting what is
    // at the path would answer a question this authority did not ask.
    expect("conflict" in reject).toBe(false);
    expect(h.pipeline.worldSeq()).toBe(100);
  });
});

describe("determinism — #124's enumerated test 2, for the pipeline", () => {
  const script = (h: ReturnType<typeof harness>): Effect[] => {
    const out: Effect[] = [];
    out.push(...submit(h.pipeline, ALICE));
    out.push(...submit(h.pipeline, BOB, { path: "entities/chair" }));
    h.leases.take({ path: "entities/table-1", holder: String(BOB) });
    out.push(...submit(h.pipeline, ALICE));
    out.push(...submit(h.pipeline, ALICE, { if_match: 7, if_absent: 40 }));
    out.push(...submit(h.pipeline, ALICE, { if_absent: 40 }));
    h.advance(31_000);
    out.push(...submit(h.pipeline, ALICE));
    return out;
  };

  it("produces byte-identical effect traces across two runs", () => {
    expect(JSON.stringify(script(harness()), null, 1)).toBe(JSON.stringify(script(harness()), null, 1));
  });

  it("produces a trace worth comparing", () => {
    const trace = script(harness());
    expect(trace.length).toBeGreaterThan(8);
    expect(new Set(types(trace)).size).toBeGreaterThan(3);
  });
});
