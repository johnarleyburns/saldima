// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { FakeEmail } from "../../../packages/testkit/src/email/fake-email.ts";
import { hashPassword } from "./auth.ts";
import { isoAfter } from "./time/system-clock.ts";
import { InMemoryTotpResetStore } from "./totp-reset.test-fakes.ts";
import {
  confirmTotpReset,
  RESET_MAX_REQUESTS_PER_WINDOW,
  RESET_TOKEN_TTL_SECONDS,
  RESET_WINDOW_SECONDS,
  requestTotpReset,
  type TotpResetDeps,
} from "./totp-reset.ts";

const CORRECT_PASSWORD = "correct horse battery staple";
const START = "2026-01-01T00:00:00.000Z";

function confirmUrl(rawToken: string): string {
  return `https://alice.example.test/app/security/totp/reset/confirm?token=${rawToken}`;
}

function tokenFromEmailText(text: string): string {
  const match = /[?&]token=([^&\s]+)/.exec(text);
  if (!match?.[1]) throw new Error("no token in email text");
  return match[1];
}

async function setup() {
  const store = new InMemoryTotpResetStore();
  const email = new FakeEmail();
  await store.addUser({
    id: "user-1",
    email: "owner@example.test",
    passwordHash: await hashPassword(CORRECT_PASSWORD),
  });
  let now = START;
  const deps: TotpResetDeps = {
    store,
    email,
    now: () => now,
  };
  return {
    store,
    email,
    deps,
    advance(seconds: number) {
      now = isoAfter(now, seconds);
    },
  };
}

describe("requestTotpReset / confirmTotpReset", () => {
  it("full happy path: request, email, confirm, credential cleared", async () => {
    const { deps, email, store } = await setup();

    const outcome = await requestTotpReset(
      deps,
      "user-1",
      CORRECT_PASSWORD,
      confirmUrl,
    );
    expect(outcome).toBe("sent");
    expect(email.messages).toHaveLength(1);
    expect(email.messages[0]?.to).toBe("owner@example.test");

    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");
    expect(rawToken).toBeTruthy();

    const confirmed = await confirmTotpReset(deps, rawToken, CORRECT_PASSWORD);
    expect(confirmed).toBe("cleared");
    expect(store.clearedCredentials).toEqual(["user-1"]);
  });

  it("rejects an expired token", async () => {
    const { deps, email, advance } = await setup();

    await requestTotpReset(deps, "user-1", CORRECT_PASSWORD, confirmUrl);
    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");

    advance(RESET_TOKEN_TTL_SECONDS + 1);

    const confirmed = await confirmTotpReset(deps, rawToken, CORRECT_PASSWORD);
    expect(confirmed).toBe("invalid-token");
  });

  it("rejects a token that was already used", async () => {
    const { deps, email, store } = await setup();

    await requestTotpReset(deps, "user-1", CORRECT_PASSWORD, confirmUrl);
    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");

    expect(await confirmTotpReset(deps, rawToken, CORRECT_PASSWORD)).toBe("cleared");
    expect(store.clearedCredentials).toHaveLength(1);

    const secondAttempt = await confirmTotpReset(deps, rawToken, CORRECT_PASSWORD);
    expect(secondAttempt).toBe("invalid-token");
    // The credential-clear from the first, valid use is not repeated.
    expect(store.clearedCredentials).toHaveLength(1);
  });

  it("rejects the wrong password even against a valid, unused token", async () => {
    const { deps, email, store } = await setup();

    await requestTotpReset(deps, "user-1", CORRECT_PASSWORD, confirmUrl);
    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");

    const confirmed = await confirmTotpReset(deps, rawToken, "not the right password");
    expect(confirmed).toBe("wrong-password");
    expect(store.clearedCredentials).toHaveLength(0);

    // The token is still unused and can be completed with the right password.
    expect(await confirmTotpReset(deps, rawToken, CORRECT_PASSWORD)).toBe("cleared");
  });

  it("reports the wrong password at the request step without sending email", async () => {
    const { deps, email } = await setup();

    const outcome = await requestTotpReset(deps, "user-1", "nope", confirmUrl);
    expect(outcome).toBe("wrong-password");
    expect(email.messages).toHaveLength(0);
  });

  it("rate-limits repeated reset requests for the same account", async () => {
    const { deps, email } = await setup();

    for (let i = 0; i < RESET_MAX_REQUESTS_PER_WINDOW; i += 1) {
      const outcome = await requestTotpReset(
        deps,
        "user-1",
        CORRECT_PASSWORD,
        confirmUrl,
      );
      expect(outcome).toBe("sent");
    }
    expect(email.messages).toHaveLength(RESET_MAX_REQUESTS_PER_WINDOW);

    const limited = await requestTotpReset(
      deps,
      "user-1",
      CORRECT_PASSWORD,
      confirmUrl,
    );
    expect(limited).toBe("rate-limited");
    // No further email was sent for the limited attempt.
    expect(email.messages).toHaveLength(RESET_MAX_REQUESTS_PER_WINDOW);
  });

  it("counts wrong-password attempts toward the rate limit too", async () => {
    const { deps } = await setup();

    for (let i = 0; i < RESET_MAX_REQUESTS_PER_WINDOW; i += 1) {
      expect(await requestTotpReset(deps, "user-1", "nope", confirmUrl)).toBe(
        "wrong-password",
      );
    }
    expect(await requestTotpReset(deps, "user-1", CORRECT_PASSWORD, confirmUrl)).toBe(
      "rate-limited",
    );
  });

  it("resets the rate limit once the rolling window elapses", async () => {
    const { deps, email, advance } = await setup();

    for (let i = 0; i < RESET_MAX_REQUESTS_PER_WINDOW; i += 1) {
      await requestTotpReset(deps, "user-1", CORRECT_PASSWORD, confirmUrl);
    }
    expect(await requestTotpReset(deps, "user-1", CORRECT_PASSWORD, confirmUrl)).toBe(
      "rate-limited",
    );

    advance(RESET_WINDOW_SECONDS + 1);

    expect(await requestTotpReset(deps, "user-1", CORRECT_PASSWORD, confirmUrl)).toBe(
      "sent",
    );
    expect(email.messages).toHaveLength(RESET_MAX_REQUESTS_PER_WINDOW + 1);
  });

  it("degrades gracefully with no email port configured", async () => {
    const store = new InMemoryTotpResetStore();
    await store.addUser({
      id: "user-1",
      email: "owner@example.test",
      passwordHash: await hashPassword(CORRECT_PASSWORD),
    });
    const deps: TotpResetDeps = { store, now: () => START };

    const outcome = await requestTotpReset(
      deps,
      "user-1",
      CORRECT_PASSWORD,
      confirmUrl,
    );
    expect(outcome).toBe("sent");
  });

  it("rejects confirmation for an unknown token", async () => {
    const { deps } = await setup();
    expect(await confirmTotpReset(deps, "not-a-real-token", CORRECT_PASSWORD)).toBe(
      "invalid-token",
    );
  });

  it("rejects a reset request for an unknown user without touching rate limits", async () => {
    const { deps, email } = await setup();
    expect(
      await requestTotpReset(deps, "no-such-user", CORRECT_PASSWORD, confirmUrl),
    ).toBe("wrong-password");
    expect(email.messages).toHaveLength(0);
  });
});
