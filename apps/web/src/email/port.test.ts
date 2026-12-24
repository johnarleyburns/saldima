// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";

import { smtpEmailPort } from "./port.ts";

const SINK = "http://127.0.0.1:2526/messages";
const message = { to: "a@example.test", subject: "s", text: "t" };

describe("where email goes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("never goes to the test sink outside local development", () => {
    for (const ENVIRONMENT of ["production", "Local", "", undefined]) {
      const env = { EMAIL_SINK_URL: SINK, ...(ENVIRONMENT && { ENVIRONMENT }) };
      expect(smtpEmailPort(env)).toBeUndefined();
    }
  });

  it("goes to the sink in local development, and a refusal is an error", async () => {
    const sent = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", sent);
    const port = smtpEmailPort({ EMAIL_SINK_URL: SINK, ENVIRONMENT: "local" });
    await port?.send(message);
    expect(sent).toHaveBeenCalledWith(SINK, {
      method: "POST",
      body: JSON.stringify(message),
    });
    sent.mockResolvedValue(new Response(null, { status: 500 }));
    await expect(port?.send(message)).rejects.toThrow("500");
  });
});
