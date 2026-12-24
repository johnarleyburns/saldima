// SPDX-License-Identifier: AGPL-3.0-only
//
// Secondary KV index letting a returning owner who remembers their email
// but not their book's own address recover it from /signin. Written once
// per tenant at provisioning time (provision.ts); read-only from the
// email-lookup route (app.ts). Keyed by lowercased email because KV keys
// are case-sensitive and a human may type their own email in any case.
//
// This is deliberately the simpler, safer half of the owner's "enter your
// email and the book login will be sent to you" request: an address
// reminder, not a passwordless magic login link. A magic link needs its
// own token generation, expiry and one-time-use design -- a bigger,
// separate, more security-sensitive feature that should be scoped and
// built on its own, not guessed at here.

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

/** The reminder email's body: just the address(es), nothing that bypasses sign-in. */
export function bookAddressEmailText(hosts: readonly string[]): string {
  const urls = hosts.map((host) => `https://${host}`);
  return hosts.length === 1
    ? [
        "Here is the address of your Saldima book:",
        "",
        urls[0],
        "",
        "Bookmark it -- that's where you sign in.",
      ].join("\n")
    : [
        "Here are the addresses of your Saldima books:",
        "",
        ...urls,
        "",
        "Bookmark the one you want -- that's where you sign in.",
      ].join("\n");
}
