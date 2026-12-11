// SPDX-License-Identifier: AGPL-3.0-only

import type {
  PasswordResetAttempt,
  PasswordResetStore,
  PasswordResetToken,
  PasswordResetUser,
} from "./password-reset.ts";

/** In-memory `PasswordResetStore`, mirroring `InMemoryTotpResetStore`'s role:
 * good enough to unit test the reset flow's decisions without a real
 * Durable Object or SQLite. */
export class InMemoryPasswordResetStore implements PasswordResetStore {
  private readonly usersById = new Map<string, PasswordResetUser>();
  private readonly usersByEmail = new Map<string, PasswordResetUser>();
  private readonly attempts = new Map<string, PasswordResetAttempt>();
  private readonly tokens = new Map<string, PasswordResetToken>();
  /** `userId -> passwordHash` set by `setPasswordHash`, for assertions. */
  readonly passwordHashes = new Map<string, string>();
  /** Every userId `invalidateAllSessions` was called with, for assertions. */
  readonly invalidatedSessionsFor: string[] = [];

  addUser(user: PasswordResetUser): void {
    this.usersById.set(user.id, user);
    this.usersByEmail.set(user.email.toLowerCase(), user);
  }

  async getUserByEmail(email: string): Promise<PasswordResetUser | null> {
    return this.usersByEmail.get(email.toLowerCase()) ?? null;
  }

  async getAttempt(emailKey: string): Promise<PasswordResetAttempt | null> {
    return this.attempts.get(emailKey) ?? null;
  }

  async setAttempt(emailKey: string, attempt: PasswordResetAttempt): Promise<void> {
    this.attempts.set(emailKey, attempt);
  }

  async createToken(token: PasswordResetToken): Promise<void> {
    this.tokens.set(token.tokenHash, token);
  }

  async getToken(tokenHash: string): Promise<PasswordResetToken | null> {
    return this.tokens.get(tokenHash) ?? null;
  }

  async markTokenUsed(tokenHash: string, usedAt: string): Promise<void> {
    const token = this.tokens.get(tokenHash);
    if (!token) return;
    this.tokens.set(tokenHash, { ...token, usedAt });
  }

  async setPasswordHash(userId: string, passwordHash: string): Promise<void> {
    this.passwordHashes.set(userId, passwordHash);
  }

  async invalidateAllSessions(userId: string): Promise<void> {
    this.invalidatedSessionsFor.push(userId);
  }
}
