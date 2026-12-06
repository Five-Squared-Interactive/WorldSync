// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The negotiator: version and channels, settled once at attach.
 *
 * Design §2: "version + channel negotiation at attach — produces the
 * session's capability record (state channel present or degraded tick)".
 *
 * Three rules from the documents shape every test here.
 *
 * **One round.** §6: "Negotiation is one round — hello names the client's
 * version; there is no multi-round dance." A mismatch is a refusal naming
 * what the authority speaks, never a counter-offer.
 *
 * **C3: the absence of the unreliable channel is a DEGRADATION, never an
 * error.** Tier 1's own words: "the optional unreliable channel is negotiated
 * at session start; absence degrades tick rate, never errors". A client that
 * asks for ops only is a conforming client on the design's DEFAULT binding
 * (§2.1: "WebSocket … ops channel only, reliable-only degradation per C3").
 * If that were refused, the most common transport in the design could not
 * attach at all.
 *
 * **The cadence is not this engine's to invent.** No document gives a tick
 * number for either state, and no field of `session/hello` or
 * `session/welcome` carries one — both bodies carry `channels`, a list of
 * strings, and the grammar gate fails a change that adds a field to either.
 * So the capability record says WHETHER the state channel is present, and
 * the rate at which a host clocks its frames is the host's. "Degraded tick"
 * is spelled `stateChannel: false`, a judgement call where the documents
 * are silent.
 */
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../src/codec.js";
import { negotiate } from "../src/negotiator.js";

const ok = (result: ReturnType<typeof negotiate>) => {
  if (!result.ok) throw new Error(`expected a negotiated session, got ${result.code}`);
  return result.capabilities;
};

describe("version, in one round (#124)", () => {
  it("accepts the version this engine speaks", () => {
    expect(negotiate({ v: PROTOCOL_VERSION, channels: ["ops"] }).ok).toBe(true);
  });

  it("refuses any other version and NAMES what it speaks", () => {
    // §9's UNSUPPORTED_VERSION: "no protocol version in common; body names
    // the authority's". A deny without `versions` leaves a shell able to say
    // only "it didn't work", when the degradation §6 calls first-class is
    // "load the world frozen and SAY WHY".
    for (const v of [1, 2, 4, 99]) {
      const r = negotiate({ v, channels: ["ops"] });
      expect(r.ok, `v=${v}`).toBe(false);
      if (r.ok) continue;
      expect(r.code).toBe("UNSUPPORTED_VERSION");
      expect(r.versions).toEqual([PROTOCOL_VERSION]);
    }
  });

  it("treats a missing or non-integer version as a version refusal, not a crash", () => {
    // The codec guarantees a well-formed ENVELOPE, not a well-formed body.
    // `v` inside the hello body is the client's claim and arrives unchecked.
    for (const v of [undefined, null, "3", 3.5, Number.NaN, {}]) {
      const r = negotiate({ v, channels: ["ops"] });
      expect(r.ok, String(v)).toBe(false);
      if (!r.ok) expect(r.code).toBe("UNSUPPORTED_VERSION");
    }
  });

  it("checks the version before the channels", () => {
    // §10.1's alt ladder puts "no shared version" first, and it matters:
    // a client from another protocol generation will have a channel list
    // this engine does not recognise, and telling it the channels are wrong
    // sends it to fix the wrong thing.
    const r = negotiate({ v: 2, channels: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("UNSUPPORTED_VERSION");
  });
});

describe("channels, and C3's degradation (#124)", () => {
  it("gives both channels to a client that asked for both", () => {
    const caps = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops", "state"] }));
    expect(caps.channels).toEqual(["ops", "state"]);
    expect(caps.stateChannel).toBe(true);
  });

  it("gives an ops-only client a SESSION, degraded — never a deny", () => {
    // C3 itself, and the design's default binding is exactly this client.
    const caps = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops"] }));
    expect(caps.channels).toEqual(["ops"]);
    expect(caps.stateChannel).toBe(false);
  });

  it("invents no tick number, because no document carries one", () => {
    // Guarding against the obvious future mistake: someone adds `tickHz: 60`
    // here, a host starts trusting it, and the engine has quietly minted a
    // normative constant the protocol never agreed. The record says whether
    // the channel is there. Cadence belongs to whoever owns a clock.
    const caps = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops", "state"] }));
    expect(Object.keys(caps).sort()).toEqual(["channels", "stateChannel"]);
  });

  it("ignores channels it does not know rather than refusing the attach", () => {
    // Unknown elements are ignored, never fatal — Principle 7 applied to the
    // channel list. A future binding naming a third class must not lock this
    // engine's clients out of a session they could otherwise join.
    const caps = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops", "state", "telepathy"] }));
    expect(caps.channels).toEqual(["ops", "state"]);
  });

  it("calls a hello with no ops channel malformed, not denied", () => {
    // §9's grammar writes the field as `channels: ["ops","state"?]` — "ops"
    // is not optional there, so a hello without it is a SHAPE violation, and
    // §7's fixed validation order refuses shape before anything stateful runs.
    //
    // It deliberately does not become a `session/deny`: that message's code
    // set is closed and contains nothing meaning "your channel list is
    // wrong". INVALID_MESSAGE is the code the design gives for exactly this
    // ("grammar/shape violation; never fatal to the session") and it rides
    // `error/notice`. This is a judgement call: the documents do not say
    // what an ops-less hello receives.
    for (const channels of [[], ["state"], "ops", undefined, null, ["state", "telepathy"]]) {
      const r = negotiate({ v: PROTOCOL_VERSION, channels });
      expect(r.ok, JSON.stringify(channels)).toBe(false);
      if (!r.ok) expect(r.code).toBe("INVALID_MESSAGE");
    }
  });

  it("is order-insensitive and duplicate-insensitive about the requested channels", () => {
    // The record is canonical however the client wrote its list, so the
    // `channels` a welcome echoes is comparable between two members.
    expect(ok(negotiate({ v: PROTOCOL_VERSION, channels: ["state", "ops"] })).channels).toEqual(["ops", "state"]);
    expect(ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops", "ops", "state"] })).channels).toEqual(["ops", "state"]);
  });

  it("ignores a non-string entry instead of throwing on it", () => {
    const caps = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops", 7, null, { state: true }] }));
    expect(caps.channels).toEqual(["ops"]);
  });
});

describe("the capability record is what the welcome echoes", () => {
  it("is frozen, so no later module can quietly re-negotiate it", () => {
    // Negotiation happens once, at attach (§2). A record a module could
    // mutate would let the session's shape change with nothing on the wire
    // saying so, and clients compute identical state or they do not.
    const caps = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops", "state"] }));
    expect(Object.isFrozen(caps)).toBe(true);
    expect(Object.isFrozen(caps.channels)).toBe(true);
  });

  it("produces equal records for equal hellos, which is what determinism needs", () => {
    const a = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["ops", "state"] }));
    const b = ok(negotiate({ v: PROTOCOL_VERSION, channels: ["state", "ops"] }));
    expect(a).toEqual(b);
  });
});
