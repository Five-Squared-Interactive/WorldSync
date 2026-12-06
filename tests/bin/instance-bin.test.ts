// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The server mode as an operator runs it: `node bin/instance.mjs`.
 *
 * The instance host is tested in-process two ways, and the shell's e2e joins
 * an in-process one from two browsers. Nothing exercised the artifact a person
 * actually starts on a box — the process, its flags, the declaration it
 * prints. Its own story verified that by hand ("the bin starts, prints the
 * address, exits on SIGTERM"). This makes it a test.
 *
 * Two things matter for a deployment and are pinned here:
 *
 *  - the line the bin PRINTS is the line an operator pastes into a world, so
 *    a client given exactly that address and session must join. Behind a
 *    container or TLS the bind address (`0.0.0.0`, `127.0.0.1`) is not the
 *    address a visitor reaches, so the bin takes `--advertise <url>` and
 *    prints that instead — otherwise the compose file's one printed line
 *    would be unusable;
 *  - bad flags refuse with a sentence and exit 2 before any socket opens.
 *
 * Needs the package built (`dist/`): the bin imports from there, which is why
 * turbo's `test` depends on `build`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { createClient, type ClientEvent } from "../../src/client.js";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN = join(pkgRoot, "bin", "instance.mjs");
const SNAPSHOT = "http://127.0.0.1:9/never/index.veml";

interface Started {
  child: ChildProcess;
  stdout: string[];
  stderr: string[];
  exited: Promise<number | null>;
}

function start(args: string[]): Started {
  const child = spawn(process.execPath, [BIN, ...args], { cwd: pkgRoot, stdio: ["ignore", "pipe", "pipe"] });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout!.on("data", (d) => stdout.push(...String(d).split(/\r?\n/).filter(Boolean)));
  child.stderr!.on("data", (d) => stderr.push(...String(d).split(/\r?\n/).filter(Boolean)));
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  return { child, stdout, stderr, exited };
}

async function until(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** The `<synchronization-service …/>` the bin printed, parsed. */
function declaration(lines: string[]): { address: string; session: string; type: string } | null {
  const line = lines.find((l) => l.includes("<synchronization-service"));
  if (!line) return null;
  const get = (name: string) => line.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? "";
  return { type: get("type"), address: get("address"), session: get("session") };
}

async function attach(url: string, tag: string) {
  const client = createClient({ credential: "room", tag });
  const events: ClientEvent[] = [];
  const socket = new WebSocket(url);
  await new Promise<void>((ok, fail) => {
    socket.once("open", () => ok());
    socket.once("error", fail);
  });
  socket.on("message", (data) => events.push(...client.receive(data.toString())));
  socket.send(client.hello());
  await until(() => events.some((e) => e.kind === "welcomed"));
  return { client, socket, events };
}

/**
 * Stop the process and say how it ended. On POSIX, SIGTERM reaches the bin's
 * handler and it exits 0 on its own. On Windows there are no signals:
 * `kill()` is TerminateProcess, no handler runs, and Node reports a null exit
 * code with the signal name. So "exited cleanly" is asserted where it can be
 * observed and recorded as unobservable where it cannot, rather than skipped
 * silently or faked.
 */
async function stop(s: Started): Promise<{ code: number | null; clean: boolean }> {
  s.child.kill("SIGTERM");
  const code = await s.exited;
  const clean = process.platform === "win32" ? code === 0 || code === null : code === 0;
  return { code, clean };
}

describe("worldsync-instance as a process", () => {
  it("the package is built, or none of this can run", () => {
    expect(existsSync(join(pkgRoot, "dist", "hosts", "instance.js"))).toBe(true);
  });

  it("prints a declaration a client can join on, exactly as printed; SIGTERM exits 0", async () => {
    const s = start(["--port", "0", "--session", "bin-room", "--snapshot-from", SNAPSHOT]);
    try {
      await until(() => declaration(s.stdout) !== null);
      const decl = declaration(s.stdout)!;
      expect(decl.type).toBe("worldsync");
      expect(decl.session).toBe("bin-room");
      expect(decl.address).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/$/);
      // `--port 0` is ephemeral; the printed port must be the bound one, not 0.
      expect(decl.address).not.toContain(":0/");

      const alice = await attach(decl.address, "Alice");
      const bob = await attach(decl.address, "Bob");
      await until(() => alice.events.some((e) => e.kind === "joined" && e.entry.tag === "Bob"));
      const welcome = bob.events.find((e) => e.kind === "welcomed");
      expect(welcome && welcome.kind === "welcomed" && welcome.roster.some((r) => r.tag === "Alice")).toBe(true);
      alice.socket.close();
      bob.socket.close();
    } finally {
      // Stop first, assert after: an assertion thrown inside `finally` would
      // replace whatever actually failed above with "exit code was wrong".
      const ended = await stop(s);
      expect(ended.clean, `exit code ${ended.code}`).toBe(true);
    }
  });

  it("behind a proxy the bind address is not the visitor's: --advertise is what gets printed", async () => {
    // A container binds 0.0.0.0 and sits behind TLS. The only line an operator
    // copies is the printed one, so it has to carry the address visitors use.
    const s = start([
      "--port", "0", "--session", "proxied", "--snapshot-from", SNAPSHOT,
      "--advertise", "wss://sync.example.test/",
    ]);
    try {
      await until(() => declaration(s.stdout) !== null);
      const decl = declaration(s.stdout)!;
      expect(decl.address).toBe("wss://sync.example.test/");
      expect(decl.session).toBe("proxied");
      // And the process still listens somewhere real, said on its own line.
      expect(s.stdout.some((l) => /at ws:\/\/127\.0\.0\.1:\d+\//.test(l))).toBe(true);
    } finally {
      const ended = await stop(s);
      expect(ended.clean, `exit code ${ended.code}`).toBe(true);
    }
  });

  it("refuses a bad port with a sentence and exit 2, before any socket opens", async () => {
    const s = start(["--port", "70000", "--snapshot-from", SNAPSHOT]);
    expect(await s.exited).toBe(2);
    expect(s.stderr.join("\n")).toMatch(/--port must be 0\.\.65535/);
    expect(declaration(s.stdout)).toBeNull();
  });

  it("refuses to start without --snapshot-from, saying what it is for", async () => {
    const s = start(["--port", "0"]);
    expect(await s.exited).toBe(2);
    expect(s.stderr.join("\n")).toMatch(/--snapshot-from <url> is required/);
  });
});
