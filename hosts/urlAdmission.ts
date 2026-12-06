// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Admission by asking (protocol §4.2.1, *Admit*): a rendezvous whose deployment keeps some sessions private asks the
 * party that decides who may be in them. Sessions whose names start with `prefix` are admitted only when `url`,
 * POSTed `{ session, credential }`, answers 204; every other session is admitted without asking. A credential that is
 * not a string, any other answer, a failure, or no answer within `timeoutMs` is a no. Asked again about a member
 * already present, the body says `present: true`.
 */

export interface UrlAdmissionOptions {
  /** The start of every private session's name. */
  readonly prefix: string;
  /** Where the deployment answers whether a credential admits to a session. */
  readonly url: string;
  readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  /** How long an answer may take before it counts as a no. Default 5 s. */
  readonly timeoutMs?: number;
}

export function createUrlAdmission(options: UrlAdmissionOptions): (session: string, credential: unknown, present?: boolean) => Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 5_000;
  return async (session, credential, present) => {
    if (!session.startsWith(options.prefix)) return true;
    if (typeof credential !== "string" || credential.length === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      const asked = fetchImpl(options.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // `present`: the member is already in the session and is being asked about again (§4.2.1, Staying admitted).
        body: JSON.stringify(present ? { session, credential, present: true } : { session, credential }),
      }).then(
        (res) => res.status === 204,
        () => false,
      );
      return await Promise.race([asked, late]);
    } finally {
      clearTimeout(timer);
    }
  };
}
