// SPDX-License-Identifier: AGPL-3.0-only

/**
 * "Lost your passkey?" on the connector's sign-in page: an emailed code, the
 * authenticator code if the account has one, then a new passkey. The book
 * decides whether that is enough and does the replacing; this only carries the
 * pages. See `docs/companion/SPEC.md` section 7.3.
 */

import { escapeHtml, isValidMasterKey, newSessionToken, sha256Hex } from "./auth.ts";
import {
  CREATE_EMAIL_CODE_TABLES,
  checkEmailCode,
  issueEmailCode,
  noAccountEmail,
  passkeyReplacedEmail,
  recoverCodeEmail,
  validCodeEmail,
} from "./data-access/email-codes.ts";
import {
  allowRecovery,
  CREATE_RECOVERY_TABLE,
  deleteRecovery,
  insertRecovery,
  markRecoveryVerified,
  type RecoveryRow,
  readRecovery,
} from "./data-access/recoveries.ts";
import { smtpEmailPort } from "./email/port.ts";
import { passkeyRpId } from "./passkeys.ts";
import type { OwnedBook, SignupEnv, SignupHost } from "./signup-flow.ts";
import {
  challengeIsGenuine,
  mintChallenge,
  type NewPasskey,
  PasskeyError,
  verifyNewPasskey,
} from "./webauthn.ts";

export const RECOVER_PATH = "/oauth/recover";
const RECOVERY_LIFETIME_MS = 60 * 60 * 1000;
const LOST = "That page has expired. Start again.";

type Sql = Parameters<typeof readRecovery>[0];

export class RecoverFlow {
  constructor(
    private readonly sql: Sql,
    private readonly env: SignupEnv,
    private readonly host: SignupHost,
  ) {
    for (const statement of [...CREATE_EMAIL_CODE_TABLES, CREATE_RECOVERY_TABLE]) {
      sql.exec(statement);
    }
  }

  /** `search` is the authorize request to return to, or empty from the website. */
  startPage(search: string, error = "", email = ""): Response {
    return this.page(
      "Lost your passkey?",
      error,
      `<p>We'll email you a code so you can make a new one. This signs you out everywhere, including ChatGPT and Claude.</p>
<form method="post" action="${RECOVER_PATH}/email${escapeHtml(search)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" maxlength="254" required value="${escapeHtml(email)}">
<div class="actions"><button type="submit">Continue</button></div>
</form>
<p><a href="${search ? `/oauth/authorize${escapeHtml(search)}` : "https://saldima.com/signin"}">Back to sign in</a></p>`,
    );
  }

  /** Answers every POST under `RECOVER_PATH`. The caller has checked the origin. */
  async handle(
    url: URL,
    body: Record<string, unknown>,
    ip: string,
    nowMs: number,
  ): Promise<Response> {
    if (!isValidMasterKey(this.env.MASTER_KEY)) {
      return new Response("Recovery is not configured.", { status: 503 });
    }
    const field = (name: string) => {
      const value = body[name];
      return typeof value === "string" ? value.trim() : "";
    };
    const action = url.pathname.slice(RECOVER_PATH.length + 1);
    if (action === "email") {
      const refused = url.search
        ? this.host.refuseRequest(url.origin, url.search)
        : null;
      if (refused) return refused;
      return this.start(url.search, field("email").toLowerCase(), ip, nowMs);
    }
    const flow = field("flow");
    const flowHash = await sha256Hex(flow);
    const recovery = flow ? readRecovery(this.sql, flowHash, nowMs) : null;
    if (action === "passkey-options") return this.options(recovery, url, nowMs);
    if (!recovery) {
      return this.page("Start again", "", `<p>${LOST}</p>`);
    }
    if (action === "code") return this.code(flow, recovery, field("code"), nowMs);
    if (!recovery.verified) {
      return action === "resend"
        ? this.sendCode(flow, recovery, ip, nowMs)
        : this.codePage(flow, recovery);
    }
    if (action === "resend") return this.confirm(flow, recovery, "", "");
    if (action === "confirm") {
      return this.confirm(flow, recovery, field("book"), field("totp"));
    }
    if (action === "passkey") return this.passkey(flow, recovery, url, body, nowMs);
    return new Response("Not found", { status: 404 });
  }

  // MARK: - Pages

  private page(title: string, error: string, form: string): Response {
    return this.host.page(
      title,
      `<h1>${escapeHtml(title)}</h1>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
${form}`,
    );
  }

  private codePage(flow: string, recovery: RecoveryRow, error = ""): Response {
    const hidden = `<input type="hidden" name="flow" value="${escapeHtml(flow)}">`;
    // The same words whether or not the address has an account.
    return this.page(
      "Enter the code",
      error,
      `<p>We emailed <strong>${escapeHtml(recovery.email)}</strong>. If it has an account, the email has a 6-digit code.</p>
<form method="post" action="${RECOVER_PATH}/code">${hidden}
<label for="code">6-digit code</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required autofocus>
<div class="actions"><button type="submit">Continue</button></div>
</form>
<form method="post" action="${RECOVER_PATH}/resend">${hidden}
<div class="actions"><button type="submit" class="secondary">Send another email</button></div>
</form>`,
    );
  }

  private confirmPage(
    flow: string,
    books: readonly OwnedBook[],
    chosen: string,
    askTotp: boolean,
    error = "",
  ): Response {
    const select =
      books.length > 1
        ? `<label for="book">Book</label>
<select id="book" name="book">${books
            .map(
              (book) =>
                `<option value="${escapeHtml(book.tenantId)}"${book.tenantId === chosen ? " selected" : ""}>${escapeHtml(book.name)} (${escapeHtml(book.host)})</option>`,
            )
            .join("")}</select>`
        : "";
    const totp = askTotp
      ? `<label for="totp">Code from your authenticator app</label>
<input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required>
<p class="muted">Your account uses an authenticator app, so email alone can't open it. Lost that too? <a href="https://saldima.com/support" target="_blank" rel="noopener">Get help</a>.</p>`
      : "";
    return this.page(
      askTotp ? "Confirm it's you" : "Which book?",
      error,
      `<form method="post" action="${RECOVER_PATH}/confirm">
<input type="hidden" name="flow" value="${escapeHtml(flow)}">
${select}
${totp}
<div class="actions"><button type="submit">Continue</button></div>
</form>`,
    );
  }

  private passkeyPage(flow: string, error = ""): Response {
    return this.page(
      "Make a new passkey",
      error,
      `<p>Your old passkeys stop working, and everything signed in to this account is signed out.</p>
<form id="passkey-signup" method="post" action="${RECOVER_PATH}/passkey" data-options="${RECOVER_PATH}/passkey-options">
<input type="hidden" name="flow" value="${escapeHtml(flow)}">
<div class="actions"><button type="submit">Create passkey</button></div>
<p id="passkey-signup-status" role="status"></p>
</form>
<script type="module" src="/passkey.js"></script>`,
    );
  }

  // MARK: - Steps

  private async start(
    search: string,
    email: string,
    ip: string,
    nowMs: number,
  ): Promise<Response> {
    if (!validCodeEmail(email)) {
      return this.startPage(search, "Enter a valid email address.", email);
    }
    const flow = await newSessionToken();
    const flowHash = await sha256Hex(flow);
    insertRecovery(
      this.sql,
      flowHash,
      search,
      email,
      nowMs,
      nowMs + RECOVERY_LIFETIME_MS,
    );
    const recovery = readRecovery(this.sql, flowHash, nowMs);
    if (!recovery) return this.startPage(search, LOST, email);
    return this.sendCode(flow, recovery, ip, nowMs);
  }

  private async sendCode(
    flow: string,
    recovery: RecoveryRow,
    ip: string,
    nowMs: number,
  ): Promise<Response> {
    const { email, flowHash } = recovery;
    const code = await issueEmailCode(this.sql, this.env.MASTER_KEY ?? "", {
      flowHash,
      purpose: "recover",
      email,
      ip,
      nowMs,
    });
    if (!code) {
      return this.codePage(
        flow,
        recovery,
        "We've sent several emails already. Check your inbox and spam folder, or try again in an hour.",
      );
    }
    const known = (await this.host.booksForEmail(email)).length > 0;
    if (!(await this.send(email, known ? recoverCodeEmail(code) : noAccountEmail()))) {
      return this.startPage(
        recovery.search,
        "We couldn't send the email just now. Try again in a minute.",
        email,
      );
    }
    return this.codePage(flow, recovery);
  }

  private async send(
    to: string,
    message: { subject: string; text: string },
  ): Promise<boolean> {
    try {
      const sender = smtpEmailPort(this.env);
      if (!sender) throw new Error("no email sender is configured");
      await sender.send({ to, ...message });
      return true;
    } catch (error) {
      console.error("recover_email_failed", error);
      return false;
    }
  }

  private async code(
    flow: string,
    recovery: RecoveryRow,
    code: string,
    nowMs: number,
  ): Promise<Response> {
    if (!recovery.verified) {
      const result = await checkEmailCode(this.sql, this.env.MASTER_KEY ?? "", {
        flowHash: recovery.flowHash,
        purpose: "recover",
        code,
        nowMs,
      });
      if (result === "retry") {
        return this.codePage(flow, recovery, "That code isn't right. Try again.");
      }
      if (result === "ended") {
        return this.codePage(
          flow,
          recovery,
          "That code has expired or was tried too many times. Send another email.",
        );
      }
      markRecoveryVerified(this.sql, recovery.flowHash);
    }
    return this.confirm(flow, recovery, "", "");
  }

  /** Picks the book, and lets that book say whether it needs more proof. */
  private async confirm(
    flow: string,
    recovery: RecoveryRow,
    tenantId: string,
    totp: string,
  ): Promise<Response> {
    const books = await this.host.booksForEmail(recovery.email);
    const book =
      books.length === 1
        ? books[0]
        : books.find((candidate) => candidate.tenantId === tenantId);
    if (!book) return this.confirmPage(flow, books, "", false);
    const response = await this.host.askBook(book, "/internal/passkey/recover-check", {
      email: recovery.email,
      totp,
    });
    const reply = (await response.json().catch(() => ({}))) as {
      error?: string;
      userId?: string;
      userHandle?: string;
      proof?: string;
    };
    if (reply.error === "totp_required") {
      return this.confirmPage(flow, books, book.tenantId, true);
    }
    if (reply.error === "invalid_totp" || reply.error === "locked") {
      return this.confirmPage(
        flow,
        books,
        book.tenantId,
        true,
        reply.error === "locked"
          ? "Too many attempts. Try again later."
          : "That code isn't right. Try the next one.",
      );
    }
    if (!response.ok || !reply.userId || !reply.userHandle || !reply.proof) {
      return this.startPage(
        recovery.search,
        "We couldn't open that account. Try again.",
        recovery.email,
      );
    }
    allowRecovery(this.sql, recovery.flowHash, {
      tenantId: book.tenantId,
      userId: reply.userId,
      userHandle: reply.userHandle,
      proof: reply.proof,
    });
    return this.passkeyPage(flow);
  }

  private async options(
    recovery: RecoveryRow | null,
    url: URL,
    nowMs: number,
  ): Promise<Response> {
    if (!recovery?.proof) return Response.json({ error: LOST }, { status: 400 });
    return Response.json(
      {
        challenge: await mintChallenge(
          this.env.MASTER_KEY ?? "",
          `recover-page:${recovery.flowHash}`,
          nowMs,
        ),
        rpId: passkeyRpId(url.hostname, this.env.PASSKEY_RP_ID),
        userHandle: recovery.userHandle,
        userName: recovery.email,
        existing: [],
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  private async passkey(
    flow: string,
    recovery: RecoveryRow,
    url: URL,
    body: Record<string, unknown>,
    nowMs: number,
  ): Promise<Response> {
    const { flowHash, search, email, tenantId, userId, userHandle, proof } = recovery;
    if (!tenantId || !userId || !userHandle || !proof) {
      return this.confirm(flow, recovery, "", "");
    }
    const challenge = typeof body.challenge === "string" ? body.challenge : "";
    const key = this.env.MASTER_KEY ?? "";
    const purpose = `recover-page:${flowHash}`;
    if (!(await challengeIsGenuine(key, purpose, challenge, nowMs))) {
      return this.passkeyPage(flow, "That took too long. Try again.");
    }
    let passkey: NewPasskey;
    try {
      passkey = await verifyNewPasskey(
        {
          clientDataJSON: body.clientDataJSON,
          attestationObject: body.attestationObject,
        },
        {
          challenge,
          origins: [url.origin],
          rpId: passkeyRpId(url.hostname, this.env.PASSKEY_RP_ID),
        },
      );
    } catch (error) {
      if (!(error instanceof PasskeyError)) throw error;
      console.error("recover_passkey_refused", error.message);
      return this.passkeyPage(flow, "That passkey could not be created. Try again.");
    }
    const book = (await this.host.booksForEmail(email)).find(
      (candidate) => candidate.tenantId === tenantId,
    );
    if (!book) return this.startPage(search, LOST, email);
    // Before the old ones go, so the new passkey always leads somewhere.
    await this.env.KV.put(
      `passkey:${userHandle}`,
      JSON.stringify({ tenantId, host: book.host, userId }),
    );
    const response = await this.host.askBook(book, "/internal/passkey/recover", {
      userId,
      proof,
      passkey,
    });
    if (!response.ok) {
      // The proof lasts five minutes and works once: prove it again.
      return this.confirm(flow, recovery, tenantId, "");
    }
    const { bookName } = (await response.json()) as { bookName: string };
    deleteRecovery(this.sql, flowHash);
    await this.send(email, passkeyReplacedEmail());
    if (!search) {
      return this.page(
        "You have a new passkey",
        "",
        `<p>Everything else was signed out.</p><p><a href="https://saldima.com/signin">Sign in</a></p>`,
      );
    }
    return this.host.finish(url.origin, search, {
      tenantId,
      host: book.host,
      userId,
      email,
      bookName,
    });
  }
}
