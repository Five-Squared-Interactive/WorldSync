// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Admission by asking (`createUrlAdmission`): sessions under a private prefix
 * are admitted only when the deployment's address, asked with the session and
 * the credential, says yes (204). Every other session is admitted as before. A
 * no, a failure or a slow answer is a no.
 */
import { describe, expect, it } from "vitest";
import { createUrlAdmission } from "../../hosts/urlAdmission.js";

const asking = (status: number | "throw" | "hang") => {
  const asked: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    asked.push({ url, body: JSON.parse(String(init?.body)) });
    if (status === "throw") throw new Error("down");
    if (status === "hang") return new Promise(() => {});
    return new Response(null, { status });
  };
  return { asked, admit: createUrlAdmission({ prefix: "private.", url: "http://host.internal/room-admit", fetchImpl, timeoutMs: 50 }) };
};

describe("admission by asking the deployment", () => {
  it("a session outside the private prefix is admitted without asking", async () => {
    const { admit, asked } = asking(403);
    expect(await admit("w_open", "public")).toBe(true);
    expect(asked).toEqual([]);
  });

  it("a private session is admitted only on a 204, asked with the session and the credential", async () => {
    const yes = asking(204);
    expect(await yes.admit("private.w1", "a-ticket")).toBe(true);
    expect(yes.asked).toEqual([{ url: "http://host.internal/room-admit", body: { session: "private.w1", credential: "a-ticket" } }]);
    expect(await asking(403).admit("private.w1", "a-ticket")).toBe(false);
    expect(await asking(200).admit("private.w1", "a-ticket")).toBe(false);
  });

  it("asking again about a member already present says so, so the deployment may judge it as present (#897)", async () => {
    const yes = asking(204);
    expect(await yes.admit("private.w1", "a-ticket", true)).toBe(true);
    expect(yes.asked).toEqual([{ url: "http://host.internal/room-admit", body: { session: "private.w1", credential: "a-ticket", present: true } }]);
  });

  it("a credential that is not a string, a failure, or no answer in time is a no", async () => {
    const yes = asking(204);
    expect(await yes.admit("private.w1", undefined)).toBe(false);
    expect(await yes.admit("private.w1", { ticket: "x" })).toBe(false);
    expect(yes.asked).toEqual([]);
    expect(await asking("throw").admit("private.w1", "t")).toBe(false);
    expect(await asking("hang").admit("private.w1", "t")).toBe(false);
  });
});
