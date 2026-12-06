// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * `@fivesqd/worldsync` — the sans-I/O engine, as one artifact.
 *
 * What a shell imports to be IN a session: `createClient`. What a host
 * adapter imports to BE the session: `createAuthority`. The codec and the
 * effect/host types are the seam both sit on. Host adapters themselves are
 * subpath exports (`./hosts/instance`), because each one is the platform-
 * aware code this root deliberately does not contain.
 */

export {
  decodeFrame,
  encodeFrame,
  isMessageType,
  MAX_FRAME_BYTES,
  MESSAGES,
  PROTOCOL_VERSION,
  type DecodeFailure,
  type DecodeResult,
  type Envelope,
  type MessageType,
} from "./codec.js";

export {
  EFFECT_KINDS,
  isEffect,
  type Effect,
  type EffectKind,
  type PublishEffect,
  type SendEffect,
  type SetTimerEffect,
  type StoreOpEffect,
} from "./effects.js";

export type { HostAdapter, HostCapabilities, StateStore, VerifiedPrincipal } from "./host.js";
export type { RuntimeSeam } from "./runtime.js";
export type { RosterEntry } from "./roster.js";
export type { Channel } from "./negotiator.js";

export {
  createAuthority,
  pureSyncRuntime,
  LEASE_SWEEP_INTERVAL_MS,
  LEASE_SWEEP_TIMER,
  type Authority,
  type AuthorityOptions,
} from "./authority.js";

export {
  createClient,
  type Client,
  type ClientEvent,
  type ClientOptions,
  type ClientPosition,
  type Pose,
  type Quat,
  type Vec3,
} from "./client.js";

export {
  COMMITTED_WINDOW_CAP,
  PARKED_OP_CAP,
  PARKED_OP_DROPPED,
  TRACKED_ITEM_CAP,
  createWriter,
  type CheckpointAccept,
  type Floor,
  type Submission,
  type SubmitRequest,
  type TrackedItem,
  type Writer,
  type WriterEvent,
  type WriterOptions,
} from "./writer.js";

export { readSnapshotBody, snapshotFrames, SNAPSHOT_PART_CHARS, type CommittedEntry, type PathStamp } from "./snapshot.js";
export type { Assumption, Replica } from "./authority.js";
