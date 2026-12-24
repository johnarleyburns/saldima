// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  alreadyJoinedEmail,
  CREATE_EMAIL_CODE_TABLES,
  checkEmailCode,
  issueEmailCode,
  signupCodeEmail,
  validCodeEmail,
} from "../../../../apps/web/src/data-access/email-codes.ts";
import { ManualClock } from "../time/manual-clock.ts";

interface NamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
declare module "cloudflare:test" {
  interface ProvidedEnv {
    MCP_GATEWAY: NamespaceLike;
  }
}

type Sql = Parameters<typeof issueEmailCode>[0];
const KEY = btoa("email-code-test-master-key-32-by!".slice(0, 32));
const MINUTE = 60_000;

/** Runs `body` against the real SQLite of a gateway object of its own. */
function withCodes(
  name: string,
  body: (tools: {
    sql: Sql;
    clock: ManualClock;
    issue: (flow: string, email?: string, ip?: string) => Promise<string | null>;
    check: (flow: string, code: string) => ReturnType<typeof checkEmailCode>;
  }) => Promise<void>,
): Promise<void> {
  const stub = env.MCP_GATEWAY.get(env.MCP_GATEWAY.idFromName(`codes-${name}`));
  return runInDurableObject(
    stub as unknown as Parameters<typeof runInDurableObject>[0],
    async (_instance: unknown, state: unknown) => {
      const { sql } = (state as { storage: { sql: Sql } }).storage;
      for (const statement of CREATE_EMAIL_CODE_TABLES) sql.exec(statement);
      const clock = new ManualClock();
      let caller = 0;
      await body({
        sql,
        clock,
        issue: (flow, email = "dana@example.test", ip) => {
          caller += 1;
          return issueEmailCode(sql, KEY, {
            flowHash: flow,
            purpose: "signup",
            email,
            ip: ip ?? `10.0.0.${caller}`,
            nowMs: clock.now().getTime(),
          });
        },
        check: (flow, code) =>
          checkEmailCode(sql, KEY, {
            flowHash: flow,
            purpose: "signup",
            code,
            nowMs: clock.now().getTime(),
          }),
      });
    },
  ) as Promise<void>;
}

const wrong = (code: string | null) => (code === "000000" ? "000001" : "000000");

describe("email codes", () => {
  it("prove the address once, with or without a space typed", async () => {
    await withCodes("once", async ({ issue, check, sql }) => {
      const code = await issue("flow");
      expect(code).toMatch(/^\d{6}$/);
      const [row] = sql
        .exec("SELECT code_hash FROM mcp_gateway_email_codes")
        .toArray() as Array<{ code_hash: string }>;
      expect(row?.code_hash).not.toContain(code);
      const spaced = `${code?.slice(0, 3)} ${code?.slice(3)}`;
      expect(await check("flow", spaced)).toEqual({ email: "dana@example.test" });
      expect(await check("flow", code ?? "")).toBe("ended");
    });
  });

  it("last ten minutes", async () => {
    await withCodes("expiry", async ({ issue, check, clock }) => {
      const code = (await issue("flow")) ?? "";
      clock.advance(10 * MINUTE - 1);
      expect(await check("flow", wrong(code))).toBe("retry");
      clock.advance(1);
      expect(await check("flow", code)).toBe("ended");
    });
  });

  it("allow five tries, which a stranger's page cannot use up", async () => {
    await withCodes("tries", async ({ issue, check }) => {
      const mine = (await issue("mine")) ?? "";
      const theirs = (await issue("theirs")) ?? "";
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        expect(await check("theirs", wrong(theirs))).toBe("retry");
      }
      expect(await check("theirs", wrong(theirs))).toBe("ended");
      expect(await check("theirs", theirs)).toBe("ended");
      expect(await check("mine", mine)).toEqual({ email: "dana@example.test" });
    });
  });

  it("belong to one page and one purpose, and a new one replaces the old", async () => {
    await withCodes("bound", async ({ issue, check, sql, clock }) => {
      const first = (await issue("flow")) ?? "";
      expect(await check("another", first)).toBe("ended");
      expect(
        await checkEmailCode(sql, KEY, {
          flowHash: "flow",
          purpose: "recover",
          code: first,
          nowMs: clock.now().getTime(),
        }),
      ).toBe("ended");
      const second = (await issue("flow")) ?? "";
      if (first !== second) expect(await check("flow", first)).toBe("retry");
      expect(await check("flow", second)).toHaveProperty("email");
    });
  });

  it("stop at three an hour and ten a day for one address", async () => {
    await withCodes("address", async ({ issue, clock }) => {
      let sent = 0;
      for (let hour = 0; hour < 5; hour += 1) {
        for (let send = 0; send < 4; send += 1) {
          if (await issue(`flow-${hour}-${send}`)) sent += 1;
        }
        if (hour === 0) expect(sent).toBe(3);
        clock.advance(61 * MINUTE);
      }
      expect(sent).toBe(10);
      expect(await issue("other", "someone@example.test")).not.toBeNull();
      clock.advance(24 * 60 * MINUTE);
      expect(await issue("next-day")).not.toBeNull();
    });
  });

  it("stop at ten an hour from one place, whatever the addresses", async () => {
    await withCodes("place", async ({ issue }) => {
      const results = [];
      for (let person = 0; person < 11; person += 1) {
        results.push(
          await issue(`f${person}`, `p${person}@example.test`, "203.0.113.9"),
        );
      }
      expect(results.filter(Boolean)).toHaveLength(10);
      expect(results[10]).toBeNull();
    });
  });

  it("do not let two requests at once share the last send", async () => {
    await withCodes("race", async ({ issue }) => {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, index) => issue(`r${index}`)),
      );
      expect(results.filter(Boolean)).toHaveLength(3);
    });
  });
});

describe("what is written to people", () => {
  it("gives the code, or says there is already an account", () => {
    expect(signupCodeEmail("012345").text).toContain("012345");
    expect(alreadyJoinedEmail().text).not.toMatch(/\d{6}/);
  });

  it("accepts one plain address only", () => {
    expect(validCodeEmail("dana@example.test")).toBe(true);
    for (const bad of ["", "dana", "a@b", "a@b.c,d@e.f", "a b@c.de", "<a@b.cd>"]) {
      expect(validCodeEmail(bad), bad).toBe(false);
    }
  });
});
