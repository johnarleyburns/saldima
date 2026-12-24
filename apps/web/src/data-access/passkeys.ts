// SPDX-License-Identifier: AGPL-3.0-only

import type { NewPasskey } from "../webauthn.ts";

interface SqlLike {
  exec(
    query: string,
    ...bindings: Array<string | number | null>
  ): { toArray(): Array<Record<string, unknown>> };
}

/** Public keys only: nothing in these tables can sign anyone in by itself. */
export const CREATE_PASSKEY_TABLES = [
  `CREATE TABLE IF NOT EXISTS gcw_passkeys (
    credential_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL,
    backed_up INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  )`,
  // The random name a passkey knows its owner by, one for each user.
  `CREATE TABLE IF NOT EXISTS gcw_passkey_users (
    user_id TEXT PRIMARY KEY,
    user_handle TEXT NOT NULL UNIQUE
  )`,
  `CREATE TABLE IF NOT EXISTS gcw_used_challenges (
    challenge TEXT PRIMARY KEY,
    used_at TEXT NOT NULL
  )`,
] as const;

export interface PasskeyRow {
  readonly credentialId: string;
  readonly userId: string;
  readonly name: string;
  readonly publicKey: string;
  readonly counter: number;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export function listPasskeys(sql: SqlLike, userId: string): readonly PasskeyRow[] {
  return sql
    .exec(
      `SELECT credential_id, user_id, name, public_key, counter, created_at, last_used_at
       FROM gcw_passkeys WHERE user_id = ? ORDER BY created_at, credential_id`,
      userId,
    )
    .toArray()
    .map((row) => ({
      credentialId: String(row.credential_id),
      userId: String(row.user_id),
      name: String(row.name),
      publicKey: String(row.public_key),
      counter: Number(row.counter),
      createdAt: String(row.created_at),
      lastUsedAt: row.last_used_at === null ? null : String(row.last_used_at),
    }));
}

/** False when this passkey is already on file, for anyone. */
export function insertPasskey(
  sql: SqlLike,
  userId: string,
  name: string,
  passkey: NewPasskey,
  now: string,
): boolean {
  return (
    sql
      .exec(
        `INSERT INTO gcw_passkeys
           (credential_id, user_id, name, public_key, counter, backed_up, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(credential_id) DO NOTHING RETURNING credential_id`,
        passkey.credentialId,
        userId,
        name,
        passkey.publicKey,
        passkey.counter,
        passkey.backedUp ? 1 : 0,
        now,
      )
      .toArray().length === 1
  );
}

/** The passkey an answer names, if it belongs to the person its handle names. */
export function findPasskey(
  sql: SqlLike,
  userHandle: string,
  credentialId: string,
): PasskeyRow | null {
  const owner = sql
    .exec("SELECT user_id FROM gcw_passkey_users WHERE user_handle = ?", userHandle)
    .toArray()[0];
  if (!owner) return null;
  return (
    listPasskeys(sql, String(owner.user_id)).find(
      (passkey) => passkey.credentialId === credentialId,
    ) ?? null
  );
}

/**
 * Saves a sign-in. False if the counter moved while the answer was checked,
 * which means the same answer, or a copy of the passkey, got there first.
 */
export function recordPasskeyUse(
  sql: SqlLike,
  passkey: PasskeyRow,
  counter: number,
  now: string,
): boolean {
  return (
    sql
      .exec(
        `UPDATE gcw_passkeys SET counter = ?, last_used_at = ?
         WHERE credential_id = ? AND counter = ? RETURNING credential_id`,
        counter,
        now,
        passkey.credentialId,
        passkey.counter,
      )
      .toArray().length === 1
  );
}

export function renamePasskey(
  sql: SqlLike,
  userId: string,
  credentialId: string,
  name: string,
): void {
  sql.exec(
    "UPDATE gcw_passkeys SET name = ? WHERE credential_id = ? AND user_id = ?",
    name,
    credentialId,
    userId,
  );
}

/** Everything a lost device could still sign in with. */
export function deleteAllPasskeysForUser(sql: SqlLike, userId: string): void {
  sql.exec("DELETE FROM gcw_passkeys WHERE user_id = ?", userId);
}

export function deletePasskey(
  sql: SqlLike,
  userId: string,
  credentialId: string,
): void {
  sql.exec(
    "DELETE FROM gcw_passkeys WHERE credential_id = ? AND user_id = ?",
    credentialId,
    userId,
  );
}

/** The user's handle; `fresh` is kept only if they do not have one yet. */
export function passkeyUserHandle(sql: SqlLike, userId: string, fresh: string): string {
  sql.exec(
    `INSERT INTO gcw_passkey_users (user_id, user_handle) VALUES (?, ?)
     ON CONFLICT(user_id) DO NOTHING`,
    userId,
    fresh,
  );
  return String(
    sql
      .exec("SELECT user_handle FROM gcw_passkey_users WHERE user_id = ?", userId)
      .toArray()[0]?.user_handle,
  );
}

/**
 * Spends a challenge. False if it was spent before. Rows older than `forget`
 * go: by then the challenge has expired by itself.
 */
export function spendChallenge(
  sql: SqlLike,
  challenge: string,
  now: string,
  forget: string,
): boolean {
  sql.exec("DELETE FROM gcw_used_challenges WHERE used_at < ?", forget);
  return (
    sql
      .exec(
        `INSERT INTO gcw_used_challenges (challenge, used_at) VALUES (?, ?)
         ON CONFLICT(challenge) DO NOTHING RETURNING challenge`,
        challenge,
        now,
      )
      .toArray().length === 1
  );
}
