// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { closable } from "./closed.ts";

const context = {} as never;

function site() {
  const fetch = vi.fn(async () => new Response("the app"));
  const scheduled = vi.fn(async () => {});
  return { fetch, scheduled, worker: closable({ fetch, scheduled }) };
}

const get = (url: string, init?: RequestInit) => new Request(url, init);

describe("closing the hosted service", () => {
  it("changes nothing while the switch is off or misspelt", async () => {
    for (const env of [{}, { SITE_CLOSED: "" }, { SITE_CLOSED: "yes" }]) {
      const { worker, fetch, scheduled } = site();
      const response = await worker.fetch(get("https://saldima.com/"), env, context);
      expect(await response.text()).toBe("the app");
      await worker.scheduled({ cron: "0 3 * * *", scheduledTime: 0 }, env);
      expect(fetch).toHaveBeenCalledOnce();
      expect(scheduled).toHaveBeenCalledOnce();
    }
  });

  const env = { SITE_CLOSED: "on" };

  it("never reaches the app or a book, whatever is asked", async () => {
    const { worker, fetch } = site();
    for (const [url, method] of [
      ["https://saldima.com/", "GET"],
      ["https://saldima.com/login", "POST"],
      ["https://saldima.com/api/signup/checkout", "POST"],
      ["https://saldima.com/app/export/once/abc", "GET"],
      ["https://someone.saldima.com/app", "GET"],
      ["https://demo.saldima.com/app/demo", "GET"],
      ["https://mcp.saldima.com/mcp", "POST"],
      ["https://mcp.saldima.com/token", "POST"],
      ["https://saldima.com/internal/admin/demo-tenant", "POST"],
    ] as const) {
      await worker.fetch(get(url, { method }), env, context);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says that it is closed, and only the front and privacy pages are still there", async () => {
    const { worker } = site();
    const front = await worker.fetch(get("https://saldima.com/"), env, context);
    expect(front.status).toBe(200);
    expect(front.headers.get("content-type")).toContain("text/html");
    expect(await front.text()).toContain("Saldima online has closed");
    const privacy = await worker.fetch(
      get("https://saldima.com/privacy"),
      env,
      context,
    );
    expect(privacy.status).toBe(200);
    const old = await worker.fetch(get("https://saldima.com/pricing"), env, context);
    expect(old.status).toBe(410);
  });

  it("answers assistants and the app with an error they can read", async () => {
    const { worker } = site();
    for (const url of [
      "https://mcp.saldima.com/mcp",
      "https://mcp.saldima.com/.well-known/oauth-protected-resource",
      "https://someone.saldima.com/mcp",
    ]) {
      const response = await worker.fetch(get(url, { method: "POST" }), env, context);
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({
        error: "gone",
        error_description: "Saldima online has closed.",
      });
    }
  });

  it("stays healthy, so that a deploy is not rolled back", async () => {
    const { worker } = site();
    const response = await worker.fetch(
      get("https://saldima.com/health"),
      env,
      context,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"ok"');
  });

  it("stops the nightly jobs", async () => {
    const { worker, scheduled } = site();
    await worker.scheduled({ cron: "0 3 * * *", scheduledTime: 0 }, env);
    expect(scheduled).not.toHaveBeenCalled();
  });
});
