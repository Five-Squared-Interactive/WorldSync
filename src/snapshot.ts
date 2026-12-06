// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The snapshot an authority serves over the ops channel, and how a client
 * reads it back.
 *
 * `snapshot/data` is the one payload that may span frames (§7): its parts go
 * out in order on the ordered channel, and a client concatenates their `body`
 * strings. Every part also carries `committed` and the two floors, so a part
 * read on its own still says which payload it belongs to.
 *
 * The body is path-addressed (§9). Each path carries the `wid` and `seq` of
 * its last write: the wid because a client decides whether its own write
 * survived by it, and the seq because `if_match` is quoted from it. The
 * intent rides too, so a joiner can rebuild the state from the snapshot.
 *
 *     { "paths": { "<path>": { "seq": 12, "wid": "…", "intent": … } } }
 *
 * Paths are written in sorted order, so two authorities holding the same
 * stamps serve the same bytes.
 */

import { PROTOCOL_VERSION, type Envelope } from "./codec.js";
import type { Floor } from "./preconditions.js";

/** The last write at one path: what the snapshot carries for it. */
export interface PathStamp {
  readonly seq: number;
  readonly wid: string;
  readonly intent: unknown;
}

/** A `checkpoint/accept` body, as `committed` carries each one. */
export interface CommittedEntry {
  readonly epoch: number;
  readonly world_seq: number;
  readonly state_ref: string;
}

/**
 * Characters of body per part. Carried as a JSON string, a character costs at
 * most three bytes: a quote or backslash is escaped to two, anything outside
 * ASCII is two or three in UTF-8, and a surrogate pair is four for two. So a
 * part's body stays under 48 KiB, leaving the rest of the 64 KiB frame for
 * the window, the echoed rid and the envelope.
 */
export const SNAPSHOT_PART_CHARS = 16_384;
/** The longest rid a snapshot request may carry, since every part echoes it. */
export const SNAPSHOT_RID_MAX = 256;

export interface SnapshotContents {
  readonly rid: string;
  readonly worldSeq: number;
  readonly committed: readonly CommittedEntry[];
  readonly tombstoneFloor: Floor;
  readonly retentionFloor: Floor;
  readonly paths: ReadonlyMap<string, PathStamp>;
}

/** The `snapshot/data` frames for one request, in order. */
export function snapshotFrames(contents: SnapshotContents): Envelope[] {
  const paths: Record<string, PathStamp> = {};
  for (const path of [...contents.paths.keys()].sort()) {
    const stamp = contents.paths.get(path);
    if (stamp !== undefined) paths[path] = { seq: stamp.seq, wid: stamp.wid, intent: stamp.intent };
  }
  const text = JSON.stringify({ paths });
  const pieces: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(at + SNAPSHOT_PART_CHARS, text.length);
    // Never split a surrogate pair: each part must be valid text on its own.
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return pieces.map((body, part) => ({
    v: PROTOCOL_VERSION,
    type: "snapshot/data",
    body: {
      rid: contents.rid,
      world_seq: contents.worldSeq,
      part,
      of: pieces.length,
      committed: contents.committed.map((entry) => ({ ...entry })),
      tombstone_floor: contents.tombstoneFloor,
      retention_floor: contents.retentionFloor,
      body,
    },
  }));
}

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/**
 * The stamps in a reassembled body, or undefined when it is not a body of
 * this shape (a URL snapshot, or a runtime's own format). Entries that are not
 * stamps are left out rather than failing the whole body.
 */
export function readSnapshotBody(text: string): Map<string, PathStamp> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const paths = (parsed as Record<string, unknown>)["paths"];
  if (paths === null || typeof paths !== "object" || Array.isArray(paths)) return undefined;
  const out = new Map<string, PathStamp>();
  for (const [path, raw] of Object.entries(paths as Record<string, unknown>)) {
    if (raw === null || typeof raw !== "object") continue;
    const stamp = raw as Record<string, unknown>;
    if (!isInt(stamp["seq"]) || typeof stamp["wid"] !== "string") continue;
    out.set(path, Object.freeze({ seq: stamp["seq"], wid: stamp["wid"], intent: stamp["intent"] }));
  }
  return out;
}
