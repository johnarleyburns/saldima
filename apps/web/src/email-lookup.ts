// SPDX-License-Identifier: AGPL-3.0-only
//
// Which account an email belongs to: a KV entry from the lowercased email to
// the hosts of its accounts. One email has one account, and sign-up refuses a
// second. The entry is still a list because a few older emails have more; at
// sign-in the password and code decide which of those is meant, so nobody is
// ever asked for an address.

export interface LookupKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

function emailKey(email: string): string {
  return `email:${email.trim().toLowerCase()}`;
}

/** Records `host` as one of the book addresses known for `email`, idempotently. */
export async function indexEmailForHost(
  kv: LookupKv,
  email: string,
  host: string,
): Promise<void> {
  const key = emailKey(email);
  const hosts = await hostsForEmail(kv, email);
  if (hosts.includes(host)) return;
  await kv.put(key, JSON.stringify([...hosts, host]));
}

/** Takes `host` off the list kept for `email`, and the list with the last one. */
export async function removeHostFromEmail(
  kv: LookupKv & { delete(key: string): Promise<void> },
  email: string,
  host: string,
): Promise<void> {
  const left = (await hostsForEmail(kv, email)).filter((other) => other !== host);
  if (left.length > 0) await kv.put(emailKey(email), JSON.stringify(left));
  else await kv.delete(emailKey(email));
}

/** Returns the book addresses recorded for `email`, or `[]` if there are none. */
export async function hostsForEmail(kv: LookupKv, email: string): Promise<string[]> {
  const raw = await kv.get(emailKey(email));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((host): host is string => typeof host === "string")
      : [];
  } catch {
    return [];
  }
}
