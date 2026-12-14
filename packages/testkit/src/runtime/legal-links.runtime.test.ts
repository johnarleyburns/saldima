// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { totpCode } from "../../../../apps/web/src/auth.ts";

// The signed-in app shell (book.ts's `appPage`) carries the AGPL source
// offer plus the Terms and Privacy links on every page, the same set the
// public site's footer has (app.ts serves /terms and /privacy on every
// book's own host too).

interface BookNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

declare module "cloudflare:test" {
  interface ProvidedEnv {
    BOOK: BookNamespaceLike;
  }
}

type Stub = { fetch(request: Request): Promise<Response> };

function request(stub: Stub, path: string, init: RequestInit = {}): Promise<Response> {
  return stub.fetch(
    new Request(`https://alice.localhost${path}`, {
      redirect: "manual",
      ...init,
      headers: { Origin: "https://alice.localhost", ...(init.headers ?? {}) },
    }),
  );
}

describe("in-app footer", () => {
  it("links the AGPL source, Terms and Privacy from every signed-in page", async () => {
    const stub = env.BOOK.get(env.BOOK.idFromName("tenant-legal-links"));
    const setup = await request(stub, "/app/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: "local-setup-token",
        name: "Legal Links Owner",
        email: "legal@example.test",
        password: "correct horse battery staple",
        template: "personal",
      }),
    });
    const cookie = (setup.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const enrollment = await request(stub, "/app/security/totp", {
      headers: { cookie },
    });
    const secret = /data-secret="([A-Z2-7]+)"/.exec(await enrollment.text())?.[1];
    if (!secret) throw new Error("missing TOTP secret");
    await request(stub, "/app/security/totp", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: await totpCode(secret, Date.now()) }),
    });
    for (const path of ["/app/books", "/app/settings", "/app/accounts"]) {
      const html = await (await request(stub, path, { headers: { cookie } })).text();
      const footer = html.slice(html.indexOf('<footer class="appfoot">'));
      expect(footer, path).toContain(
        'href="https://github.com/johnarleyburns/saldima"',
      );
      expect(footer, path).toContain('<a href="/terms">Terms</a>');
      expect(footer, path).toContain('<a href="/privacy">Privacy</a>');
    }
  });
});
