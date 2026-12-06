// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The import ban, mechanically.
 *
 * "Sans-I/O" is the whole premise: the engine owns no sockets, no timers it
 * did not have injected, and no storage, which is what lets one artifact be
 * a browser tab, an edge function and a long-lived process without a build
 * flavour (C5). That premise is one careless import away from being false,
 * and prose cannot hold it.
 *
 * This exists before there is much `src/` on purpose: a ban added after the
 * imports are already there is a migration, not a guard.
 */
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

/** Anything that would make the engine platform-aware. */
const BANNED = [
  /\bfrom\s+['"]node:/,
  /\brequire\(\s*['"]node:/,
  /\bfrom\s+['"](?:ws|mqtt|aedes|better-sqlite3|uuid)['"]/,
  /\bfrom\s+['"](?:fs|net|http|https|dgram|tls|crypto|worker_threads|child_process)['"]/,
];

/** Platform globals a sans-I/O core must not reach for either. */
const BANNED_GLOBALS = [
  /\bWebSocket\s*\(/,
  /\bRTCPeerConnection\b/,
  /\bdocument\./,
  /\bwindow\./,
  /\blocalStorage\b/,
  /\bsetTimeout\s*\(/,
  /\bsetInterval\s*\(/,
  /\bDate\.now\s*\(/,
  /\bMath\.random\s*\(/,
];

function sources(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(entry.name)) out.push(p);
  }
  return out;
}

describe("the engine is sans-I/O (#124 test 1)", () => {
  it("has sources to check", () => {
    // A ban that passes because it found nothing is not a passing ban.
    expect(sources(srcDir).length).toBeGreaterThan(0);
  });

  it("imports no platform module anywhere in src", () => {
    for (const file of sources(srcDir)) {
      const text = fs.readFileSync(file, "utf8");
      for (const pattern of BANNED) {
        expect(pattern.test(text), `${path.relative(srcDir, file)} matches ${pattern}`).toBe(false);
      }
    }
  });

  it("reaches for no platform global, no ambient clock and no ambient randomness", () => {
    // The clock and the randomness matter as much as the sockets: enumerated
    // test 2 is "the same injected event sequence yields byte-identical
    // effect traces across two runs", which Date.now() alone would break.
    for (const file of sources(srcDir)) {
      const text = fs.readFileSync(file, "utf8");
      for (const pattern of BANNED_GLOBALS) {
        expect(pattern.test(text), `${path.relative(srcDir, file)} matches ${pattern}`).toBe(false);
      }
    }
  });

  it("would catch a violation if one were introduced", () => {
    // Calibration: the matchers must actually fire. A ban nobody has ever
    // seen refuse anything is a ban nobody knows works.
    const violation = `import { createServer } from "node:http";\nconst t = Date.now();\n`;
    expect(BANNED.some((p) => p.test(violation))).toBe(true);
    expect(BANNED_GLOBALS.some((p) => p.test(violation))).toBe(true);
  });
});
