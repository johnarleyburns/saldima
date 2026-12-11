// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { FakeEmail } from "../../../packages/testkit/src/email/fake-email.ts";
import { verifyPassword } from "./auth.ts";
import { InMemoryPasswordResetStore } from "./password-reset.test-fakes.ts";
import {
  confirmPasswordReset,
  PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW,
  PASSWORD_RESET_TOKEN_TTL_SECONDS,
  PASSWORD_RESET_WINDOW_SECONDS,
  type PasswordResetDeps,
  requestPasswordReset,
} from "./password-reset.ts";
import { isoAfter } from "./time/system-clock.ts";

const START = "2026-01-01T00:00:00.000Z";
const NEW_PASSWORD = "a brand new fourteen char password";

function confirmUrl(rawToken: string): string {
  return `https://alice.example.test/app/login/forgot/confirm?token=${rawToken}`;
}

function tokenFromEmailText(text: string): string {
  const match = /[?&]token=([^&\s]+)/.exec(text);
  if (!match?.[1]) throw new Error("no token in email text");
  return match[1];
}

function setup() {
  const store = new InMemoryPasswordResetStore();
  const email = new FakeEmail();
  store.addUser({ id: "user-1", email: "owner@example.test" });
  let now = START;
  const deps: PasswordResetDeps = {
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

describe("requestPasswordReset / confirmPasswordReset", () => {
  it("full happy path: request, email, confirm, password changed, sessions invalidated", async () => {
    const { deps, email, store } = setup();

    const outcome = await requestPasswordReset(deps, "Owner@Example.test", confirmUrl);
    expect(outcome).toBe("sent");
    expect(email.messages).toHaveLength(1);
    expect(email.messages[0]?.to).toBe("owner@example.test");

    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");
    expect(rawToken).toBeTruthy();

    const confirmed = await confirmPasswordReset(
      deps,
      rawToken,
      NEW_PASSWORD,
      NEW_PASSWORD,
    );
    expect(confirmed).toBe("reset");
    expect(store.invalidatedSessionsFor).toEqual(["user-1"]);

    const storedHash = store.passwordHashes.get("user-1");
    expect(storedHash).toBeTruthy();
    expect(await verifyPassword(NEW_PASSWORD, storedHash ?? "")).toBe(true);
    expect(await verifyPassword("not the new password", storedHash ?? "")).toBe(false);
  });

  it("never reveals whether the email matched an account: identical outcome either way", async () => {
    const { deps: depsReal, email: emailReal } = setup();
    const outcomeReal = await requestPasswordReset(
      depsReal,
      "owner@example.test",
      confirmUrl,
    );

    const { deps: depsFake, email: emailFake } = setup();
    const outcomeFake = await requestPasswordReset(
      depsFake,
      "no-such-account@example.test",
      confirmUrl,
    );

    expect(outcomeReal).toBe("sent");
    expect(outcomeFake).toBe("sent");
    // Only the real account actually gets an email -- but that's invisible
    // to the caller, who sees the same "sent" outcome in both cases.
    expect(emailReal.messages).toHaveLength(1);
    expect(emailFake.messages).toHaveLength(0);
  });

  it("rate-limits by the submitted email itself, even for an account that doesn't exist", async () => {
    const { deps } = setup();
    for (let i = 0; i < PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW; i += 1) {
      expect(await requestPasswordReset(deps, "nobody@example.test", confirmUrl)).toBe(
        "sent",
      );
    }
    expect(await requestPasswordReset(deps, "nobody@example.test", confirmUrl)).toBe(
      "rate-limited",
    );
  });

  it("rate-limits repeated reset requests for the same real account", async () => {
    const { deps, email } = setup();
    for (let i = 0; i < PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW; i += 1) {
      expect(await requestPasswordReset(deps, "owner@example.test", confirmUrl)).toBe(
        "sent",
      );
    }
    expect(email.messages).toHaveLength(PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW);

    const limited = await requestPasswordReset(deps, "owner@example.test", confirmUrl);
    expect(limited).toBe("rate-limited");
    expect(email.messages).toHaveLength(PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW);
  });

  it("resets the rate limit once the rolling window elapses", async () => {
    const { deps, email, advance } = setup();
    for (let i = 0; i < PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW; i += 1) {
      await requestPasswordReset(deps, "owner@example.test", confirmUrl);
    }
    expect(await requestPasswordReset(deps, "owner@example.test", confirmUrl)).toBe(
      "rate-limited",
    );

    advance(PASSWORD_RESET_WINDOW_SECONDS + 1);

    expect(await requestPasswordReset(deps, "owner@example.test", confirmUrl)).toBe(
      "sent",
    );
    expect(email.messages).toHaveLength(PASSWORD_RESET_MAX_REQUESTS_PER_WINDOW + 1);
  });

  it("rejects an expired token", async () => {
    const { deps, email, advance } = setup();
    await requestPasswordReset(deps, "owner@example.test", confirmUrl);
    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");

    advance(PASSWORD_RESET_TOKEN_TTL_SECONDS + 1);

    expect(await confirmPasswordReset(deps, rawToken, NEW_PASSWORD, NEW_PASSWORD)).toBe(
      "invalid-token",
    );
  });

  it("rejects a token that was already used, and does not re-run its side effects", async () => {
    const { deps, email, store } = setup();
    await requestPasswordReset(deps, "owner@example.test", confirmUrl);
    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");

    expect(await confirmPasswordReset(deps, rawToken, NEW_PASSWORD, NEW_PASSWORD)).toBe(
      "reset",
    );
    expect(store.invalidatedSessionsFor).toHaveLength(1);

    const secondAttempt = await confirmPasswordReset(
      deps,
      rawToken,
      "a different password entirely",
      "a different password entirely",
    );
    expect(secondAttempt).toBe("invalid-token");
    expect(store.invalidatedSessionsFor).toHaveLength(1);
  });

  it("rejects confirmation for an unknown token", async () => {
    const { deps } = setup();
    expect(
      await confirmPasswordReset(deps, "not-a-real-token", NEW_PASSWORD, NEW_PASSWORD),
    ).toBe("invalid-token");
  });

  it("rejects a new password shorter than the real signup minimum", async () => {
    const { deps, email } = setup();
    await requestPasswordReset(deps, "owner@example.test", confirmUrl);
    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");

    expect(await confirmPasswordReset(deps, rawToken, "too short", "too short")).toBe(
      "password-too-short",
    );

    // The token is still unused and can be completed with a valid password.
    expect(await confirmPasswordReset(deps, rawToken, NEW_PASSWORD, NEW_PASSWORD)).toBe(
      "reset",
    );
  });

  it("rejects a confirmation whose password and confirmation don't match", async () => {
    const { deps, email } = setup();
    await requestPasswordReset(deps, "owner@example.test", confirmUrl);
    const rawToken = tokenFromEmailText(email.messages[0]?.text ?? "");

    expect(
      await confirmPasswordReset(
        deps,
        rawToken,
        NEW_PASSWORD,
        "something else entirely",
      ),
    ).toBe("password-mismatch");

    expect(await confirmPasswordReset(deps, rawToken, NEW_PASSWORD, NEW_PASSWORD)).toBe(
      "reset",
    );
  });

  it("degrades gracefully with no email port configured", async () => {
    const store = new InMemoryPasswordResetStore();
    store.addUser({ id: "user-1", email: "owner@example.test" });
    const deps: PasswordResetDeps = { store, now: () => START };

    expect(await requestPasswordReset(deps, "owner@example.test", confirmUrl)).toBe(
      "sent",
    );
  });
});
