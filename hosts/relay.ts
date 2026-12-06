// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * The relay credentials a rendezvous hands out (protocol §4.2.1, *Reaching
 * each other*). A TURN server forwards the room's traffic between two
 * visitors whose networks allow no direct path; it does so for whoever
 * presents a valid credential, so the credential must be short-lived and
 * minted on a server, never written into a world document. The rendezvous
 * is that server, for exactly as long as the hand-off takes.
 *
 * A provider answers with ICE servers in the browser's own shape (each a
 * list of urls, with a username and credential for TURN). This file has the
 * one provider in use, Cloudflare's TURN service, written to the request and
 * response its documentation gives; any service that answers in that shape
 * can stand in its place behind the same interface.
 */

/** An ICE server as `RTCPeerConnection` takes it. */
export interface RelayIceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** Hands out ICE servers for the next attacher, or null when it cannot. */
export interface RelayProvider {
  iceServers(): Promise<readonly RelayIceServer[] | null>;
}

export interface CloudflareRelayOptions {
  /** The TURN key's id, from the Cloudflare dashboard. */
  keyId: string;
  /** The TURN key's API token. Never logged. */
  apiToken: string;
  /** How long a minted credential lives. Default an hour. */
  ttlSeconds?: number;
  /** How long to wait for the provider before answering without servers. Default 3 s. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export const DEFAULT_RELAY_TTL_SECONDS = 3600;
const DEFAULT_TIMEOUT_MS = 3000;
/** A credential is replaced once this share of its life has gone, so no attacher gets one about to expire. */
const REFRESH_AFTER = 0.8;

/**
 * Cloudflare TURN: `POST …/turn/keys/<id>/credentials/generate-ice-servers`
 * with the key's bearer token and `{ ttl }`, answering `{ iceServers }`.
 * One credential serves every attacher until it nears expiry; a failed or
 * malformed answer is null and the next ask is a real ask.
 */
export function createCloudflareRelay(options: CloudflareRelayOptions): RelayProvider {
  const ttl = options.ttlSeconds ?? DEFAULT_RELAY_TTL_SECONDS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(options.keyId)}/credentials/generate-ice-servers`;
  let held: { servers: readonly RelayIceServer[]; until: number } | null = null;
  let pending: Promise<readonly RelayIceServer[] | null> | null = null;

  const mint = async (): Promise<readonly RelayIceServer[] | null> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The wait is bounded twice over: the signal, for a fetch that honours
    // it, and a race, for one that does not. A hand-off must never hang on
    // the provider.
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`no answer within ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      const res = await Promise.race([
        fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ttl }),
          signal: controller.signal,
        }),
        gaveUp,
      ]);
      if (!res.ok) {
        log(`relay: the provider answered ${res.status}; attachers get no relay until it answers`);
        return null;
      }
      const data = (await res.json()) as { iceServers?: unknown };
      const servers = normalise(data.iceServers);
      if (servers.length === 0) {
        log("relay: the provider's answer carried no ice servers");
        return null;
      }
      held = { servers, until: now() + ttl * 1000 * REFRESH_AFTER };
      return servers;
    } catch (err) {
      // The message names the failure, never the token (it is not in any error).
      log(`relay: the provider could not be reached: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    async iceServers() {
      if (held && now() < held.until) return held.servers;
      // One ask at a time: visitors arriving together share the answer.
      pending ??= mint().finally(() => {
        pending = null;
      });
      return pending;
    },
  };
}

/** Keep the entries that are ICE servers; drop anything else rather than fail. */
export function normalise(raw: unknown): RelayIceServer[] {
  if (!Array.isArray(raw)) return [];
  const out: RelayIceServer[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const o = e as Record<string, unknown>;
    const urls = Array.isArray(o["urls"]) ? o["urls"].filter((u): u is string => typeof u === "string") : typeof o["urls"] === "string" ? [o["urls"]] : [];
    if (urls.length === 0) continue;
    const entry: RelayIceServer = { urls };
    if (typeof o["username"] === "string") entry.username = o["username"];
    if (typeof o["credential"] === "string") entry.credential = o["credential"];
    out.push(entry);
  }
  return out;
}
