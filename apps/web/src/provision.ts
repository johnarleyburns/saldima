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

export interface ProvisionBookEnv {
  readonly BOOK: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
  readonly PROVISION_SECRET?: string;
}

/**
 * `tenantId` is given by a caller that saved it first and may be repeating
 * itself after a crash; without one, each call makes a new book.
 */
export type ProvisionInput = Omit<SignupInput, "plan"> & {
  readonly plan: SignupInput["plan"] | "app";
  readonly tenantId?: string;
};

export interface ProvisionEmail {
  send(message: { to: string; subject: string; text: string }): Promise<void>;
}

export interface ProvisionDeps {
  readonly kv: ProvisionKv;
  readonly provisionBook: (
    tenantId: string,
    email: string,
    bookName?: string,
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

// Calls through to book.ts's `internalClaimHost` on a second, dedicated
// Book DO identity (`idFromName("claim:"+host)`, never a real tenant id)
// -- the real, atomic fix for provisionTenant's signup race (see
// provision.ts's `ProvisionDeps.claimHost` doc comment). Same bearer-secret
// convention as `bookProvisioner`'s `/internal/provision` call above.
export function hostClaimer(env: ProvisionBookEnv) {
  return async (host: string, tenantId: string): Promise<boolean> => {
    if (!env.PROVISION_SECRET) throw new Error("provisioning is not configured");
    const stub = env.BOOK.get(env.BOOK.idFromName(`claim:${host}`));
    const response = await stub.fetch(
      new Request("https://book.internal/internal/claim-host", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.PROVISION_SECRET}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ host, tenantId }),
      }),
    );
    if (response.status === 409) return false;
    if (!response.ok) throw new Error(`Host claim failed (${response.status})`);
    return true;
  };
}

export function randomTenantId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `tenant-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function provisionTenant(
  deps: ProvisionDeps,
  input: ProvisionInput,
): Promise<ProvisionResult> {
  const host = tenantHost(input.name, deps.domain, deps.suffix);
  // Fast pre-check only: a stale/racy KV read, cheap enough to reject
  // most real "that name is taken" cases before paying for a real book
  // provision below. The *authoritative* check is `claimHost` after
  // `provisionBook` -- seeing `null` here is never enough on its own to
  // conclude the host is actually free.
  const holder = await deps.kv.get(`host:${host}`);
  if (holder && holder !== input.tenantId) throw new TenantExistsError(host);

  const tenantId = input.tenantId ?? randomTenantId();
  const { setupToken } = await deps.provisionBook(
    tenantId,
    input.email,
    input.bookName,
  );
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
  // Lets sign-in find this owner's account from the email alone.
  await indexEmailForHost(deps.kv, input.email, host);

  const scheme = deps.scheme ?? "https";
  const setupUrl = `${scheme}://${host}/app/setup?token=${encodeURIComponent(setupToken)}`;
  if (deps.email) {
    try {
      await deps.email.send({
        to: input.email,
        subject: "Your Saldima account is ready",
        text: [
          `Your Saldima account for "${input.bookName ?? input.name}" is ready.`,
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
