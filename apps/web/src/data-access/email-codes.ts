// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Six-digit codes sent by email, kept by the connector's own Durable Object.
 * A code belongs to one `flow`, a secret only that browser page holds, so a
 * stranger's wrong guesses never use up the real person's tries. See
 * `docs/companion/SPEC.md` section 7.4.
 */

import { bytesToBase64Url, masterKeyBytes, timingSafeStringEqual } from "../auth.ts";

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): unknown[] };
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
export const CODE_LIFETIME_MS = 10 * MINUTE;
export const CODE_TRIES = 5;
export const SENDS_PER_ADDRESS_HOUR = 3;
/** Not in the spec: keeps a patient guesser to fifty tries a day per address. */
export const SENDS_PER_ADDRESS_DAY = 10;
export const SENDS_PER_IP_HOUR = 10;

export type CodePurpose = "signup" | "recover";

export const CREATE_EMAIL_CODE_TABLES = [
  `CREATE TABLE IF NOT EXISTS mcp_gateway_email_codes (
    flow_hash TEXT NOT NULL,
    purpose TEXT NOT NULL,
    email TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (flow_hash, purpose)
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_gateway_code_sends (
    bucket TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcp_gateway_code_sends_bucket
    ON mcp_gateway_code_sends (bucket, sent_at)`,
] as const;

export function validCodeEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(value);
}

function newCode(): string {
  // Rejection sampling: every code is equally likely.
  const draw = new Uint32Array(1);
  do crypto.getRandomValues(draw);
  while ((draw[0] ?? 0) >= 4_294_000_000);
  return String((draw[0] ?? 0) % 1_000_000).padStart(6, "0");
}

/** Keyed, because a plain hash of six digits is undone in a moment. */
async function codeHash(
  masterKey: string,
  flowHash: string,
  purpose: CodePurpose,
  code: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(masterKeyBytes(masterKey)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = `saldima-email-code-v1\n${purpose}\n${flowHash}\n${code}`;
  const seal = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return bytesToBase64Url(new Uint8Array(seal));
}

function sentSince(sql: SqlLike, bucket: string, since: number): number {
  const row = sql
    .exec(
      "SELECT COUNT(*) AS n FROM mcp_gateway_code_sends WHERE bucket = ? AND sent_at > ?",
      bucket,
      since,
    )
    .toArray()[0] as { n: number };
  return Number(row.n);
}

/**
 * Makes the flow's code, replacing any earlier one. Null when too many were
 * sent; the limit counts requests alike for known and unknown addresses, so
 * reaching it says nothing about an account.
 */
export async function issueEmailCode(
  sql: SqlLike,
  masterKey: string,
  request: {
    readonly flowHash: string;
    readonly purpose: CodePurpose;
    readonly email: string;
    readonly ip: string;
    readonly nowMs: number;
  },
): Promise<string | null> {
  const { flowHash, purpose, email, nowMs } = request;
  const code = newCode();
  const hash = await codeHash(masterKey, flowHash, purpose, code);
  // Nothing below awaits, so two requests cannot both take the last send.
  const address = `email:${email}`;
  const ip = `ip:${request.ip}`;
  if (
    sentSince(sql, address, nowMs - HOUR) >= SENDS_PER_ADDRESS_HOUR ||
    sentSince(sql, address, nowMs - 24 * HOUR) >= SENDS_PER_ADDRESS_DAY ||
    sentSince(sql, ip, nowMs - HOUR) >= SENDS_PER_IP_HOUR
  ) {
    return null;
  }
  sql.exec("DELETE FROM mcp_gateway_code_sends WHERE sent_at < ?", nowMs - 24 * HOUR);
  sql.exec("DELETE FROM mcp_gateway_email_codes WHERE expires_at < ?", nowMs);
  for (const bucket of [address, ip]) {
    sql.exec(
      "INSERT INTO mcp_gateway_code_sends (bucket, sent_at) VALUES (?, ?)",
      bucket,
      nowMs,
    );
  }
  sql.exec(
    `INSERT INTO mcp_gateway_email_codes
       (flow_hash, purpose, email, code_hash, expires_at, tries)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT (flow_hash, purpose) DO UPDATE SET
       email = excluded.email, code_hash = excluded.code_hash,
       expires_at = excluded.expires_at, tries = 0`,
    flowHash,
    purpose,
    email,
    hash,
    nowMs + CODE_LIFETIME_MS,
  );
  return code;
}

/** The address a code proves, once. `retry` while tries remain, else `ended`. */
export async function checkEmailCode(
  sql: SqlLike,
  masterKey: string,
  request: {
    readonly flowHash: string;
    readonly purpose: CodePurpose;
    readonly code: string;
    readonly nowMs: number;
  },
): Promise<{ readonly email: string } | "retry" | "ended"> {
  const { flowHash, purpose, nowMs } = request;
  const given = await codeHash(
    masterKey,
    flowHash,
    purpose,
    request.code.replace(/\s/g, ""),
  );
  const row = sql
    .exec(
      `SELECT email, code_hash, expires_at, tries FROM mcp_gateway_email_codes
       WHERE flow_hash = ? AND purpose = ?`,
      flowHash,
      purpose,
    )
    .toArray()[0] as
    | { email: string; code_hash: string; expires_at: number; tries: number }
    | undefined;
  if (!row) return "ended";
  const forget = () =>
    sql.exec(
      "DELETE FROM mcp_gateway_email_codes WHERE flow_hash = ? AND purpose = ?",
      flowHash,
      purpose,
    );
  if (row.expires_at <= nowMs) {
    forget();
    return "ended";
  }
  if (timingSafeStringEqual(given, row.code_hash)) {
    forget();
    return { email: row.email };
  }
  if (row.tries + 1 >= CODE_TRIES) {
    forget();
    return "ended";
  }
  sql.exec(
    "UPDATE mcp_gateway_email_codes SET tries = tries + 1 WHERE flow_hash = ? AND purpose = ?",
    flowHash,
    purpose,
  );
  return "retry";
}

export function signupCodeEmail(code: string): { subject: string; text: string } {
  return {
    subject: `${code} is your Saldima code`,
    text: [
      `Your code is ${code}`,
      "",
      "Enter it on the page where you started signing up. It works for 10 minutes.",
      "",
      "If you didn't ask for this, ignore this email. Nobody can use your address without the code.",
    ].join("\n"),
  };
}

/** Sent in place of a code when the address already has a book. */
export function alreadyJoinedEmail(): { subject: string; text: string } {
  return {
    subject: "You already have a Saldima account",
    text: [
      "Someone, probably you, tried to sign up for Saldima with this address. It already has an account, so there is no code to enter.",
      "",
      "Go back and choose Sign in, or sign in here: https://saldima.com/signin",
      "",
      "If this wasn't you, ignore this email. Nothing has changed.",
    ].join("\n"),
  };
}

export function recoverCodeEmail(code: string): { subject: string; text: string } {
  return {
    subject: `${code} is your Saldima recovery code`,
    text: [
      `Your code is ${code}`,
      "",
      "Enter it to make a new passkey for your Saldima account. It works for 10 minutes.",
      "",
      "Never share this code. Saldima will not ask you for it. If you didn't ask for it, ignore this email: your account is unchanged.",
    ].join("\n"),
  };
}

/** Sent in place of a recovery code when the address has no account. */
export function noAccountEmail(): { subject: string; text: string } {
  return {
    subject: "No Saldima account for this address",
    text: [
      "Someone, probably you, tried to recover a Saldima account with this address, but it doesn't have one. You may have signed up with a different email.",
      "",
      "If this wasn't you, ignore this email.",
    ].join("\n"),
  };
}

export function passkeyReplacedEmail(): { subject: string; text: string } {
  return {
    subject: "Your Saldima passkey was replaced",
    text: [
      "A new passkey was just made for your Saldima account using a code sent to this address. Your old passkeys no longer work, and every device, app and assistant was signed out.",
      "",
      "If this was you, there is nothing more to do. Reconnect ChatGPT or Claude when you next use them.",
      "",
      'If it wasn\'t, someone may be able to read your email. Change your email password first, then use "Lost your passkey?" to take your account back, and contact us: https://saldima.com/support',
    ].join("\n"),
  };
}
