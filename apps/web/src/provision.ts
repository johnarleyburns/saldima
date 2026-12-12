// SPDX-License-Identifier: AGPL-3.0-only

import { indexEmailForHost } from "./email-lookup.ts";
import { type SignupInput, tenantHost } from "./signup.ts";

export class TenantExistsError extends Error {
  constructor(readonly host: string) {
    super(`tenant host already exists: ${host}`);
    this.name = "TenantExistsError";
  }
}

export interface ProvisionKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface ProvisionEmail {
  send(message: { to: string; subject: string; text: string }): Promise<void>;
}

export interface ProvisionDeps {
  readonly kv: ProvisionKv;
  readonly provisionBook: (
    tenantId: string,
    email: string,
  ) => Promise<{ setupToken: string }>;
  /**
   * Atomically claims `host` for `tenantId` -- see book.ts's
   * `internalClaimHost` for the real check-and-set this calls through
   * to. Resolves `true` if this call won the claim (including winning it
   * on a prior identical retry of this exact tenantId -- idempotent),
   * `false` if a *different* tenantId already holds it, in which case
   * `provisionTenant` below must not write `host:<host>` to `kv` at all.
   */
  readonly claimHost: (host: string, tenantId: string) => Promise<boolean>;
  readonly email?: ProvisionEmail | undefined;
  readonly domain: string;
  readonly suffix: string;
  readonly scheme?: "http" | "https";
}

export interface ProvisionResult {
  readonly tenantId: string;
  readonly host: string;
  readonly setupUrl: string;
}

function randomTenantId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `tenant-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function provisionTenant(
  deps: ProvisionDeps,
  input: SignupInput,
): Promise<ProvisionResult> {
  const host = tenantHost(input.name, deps.domain, deps.suffix);
  // Fast pre-check only: a stale/racy KV read, cheap enough to reject
  // most real "that name is taken" cases before paying for a real book
  // provision below. The *authoritative* check is `claimHost` after
  // `provisionBook` -- seeing `null` here is never enough on its own to
  // conclude the host is actually free.
  if (await deps.kv.get(`host:${host}`)) throw new TenantExistsError(host);

  const tenantId = randomTenantId();
  const { setupToken } = await deps.provisionBook(tenantId, input.email);
  // The real, atomic decision: deliberately placed after `provisionBook`
  // (so a transient provisioning failure never leaves this host claimed
  // forever with no book behind it -- nothing has been claimed yet if
  // the line above throws) and before every KV write below (so a lost
  // race here writes nothing at all, leaving the winner's KV state
  // untouched). See book.ts's `internalClaimHost`.
  if (!(await deps.claimHost(host, tenantId))) throw new TenantExistsError(host);
  await deps.kv.put(`host:${host}`, tenantId);
  await deps.kv.put(
    `tenant:${tenantId}`,
    JSON.stringify({ name: input.name, host, plan: input.plan, email: input.email }),
  );
  // Lets /signin's email-lookup route map this owner's email back to their
  // book's real address without a KV scan (see email-lookup.ts).
  await indexEmailForHost(deps.kv, input.email, host);

  const scheme = deps.scheme ?? "https";
  const setupUrl = `${scheme}://${host}/app/setup?token=${encodeURIComponent(setupToken)}`;
  if (deps.email) {
    try {
      await deps.email.send({
        to: input.email,
        subject: "Your Saldima book is ready",
        text: [
          `Your Saldima book "${input.name}" is ready.`,
          "",
          "Set your password and two-factor authentication here:",
          setupUrl,
          "",
          "This link expires in 24 hours.",
        ].join("\n"),
      });
    } catch (error) {
      console.error("provision_email_failed", error);
    }
  }
  return { tenantId, host, setupUrl };
}
