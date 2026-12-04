// SPDX-License-Identifier: AGPL-3.0-only

import type {
  TotpResetAttempt,
  TotpResetStore,
  TotpResetToken,
  TotpResetUser,
} from "./totp-reset.ts";

/** In-memory `TotpResetStore`, mirroring `InMemoryKeyValueStore`'s role for
 * `provisionTenant`: good enough to unit test the reset flow's decisions
 * without a real Durable Object or SQLite. */
export class InMemoryTotpResetStore implements TotpResetStore {
  private readonly users = new Map<string, TotpResetUser>();
  private readonly attempts = new Map<string, TotpResetAttempt>();
  private readonly tokens = new Map<string, TotpResetToken>();
  /** Credentials cleared by `clearTotpCredential`, for assertions. */
  readonly clearedCredentials: string[] = [];

  addUser(user: TotpResetUser): void {
    this.users.set(user.id, user);
  }

  async getUser(userId: string): Promise<TotpResetUser | null> {
    return this.users.get(userId) ?? null;
  }

  async getAttempt(userId: string): Promise<TotpResetAttempt | null> {
    return this.attempts.get(userId) ?? null;
  }

  async setAttempt(userId: string, attempt: TotpResetAttempt): Promise<void> {
    this.attempts.set(userId, attempt);
  }

  async createToken(token: TotpResetToken): Promise<void> {
    this.tokens.set(token.tokenHash, token);
  }

  async getToken(tokenHash: string): Promise<TotpResetToken | null> {
    return this.tokens.get(tokenHash) ?? null;
  }

  async markTokenUsed(tokenHash: string, usedAt: string): Promise<void> {
    const token = this.tokens.get(tokenHash);
    if (!token) return;
    this.tokens.set(tokenHash, { ...token, usedAt });
  }

  async clearTotpCredential(userId: string): Promise<void> {
    this.clearedCredentials.push(userId);
  }
}
