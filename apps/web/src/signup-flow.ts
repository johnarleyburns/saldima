// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hosted sign-up on the connector's sign-in page: email code, business, passkey,
 * then back to whatever app or assistant asked. Behind `APP_SIGNUP`. See
 * `docs/companion/SPEC.md` section 7.4.
 *
 * Everything decided along the way (ids, address) is saved before it is used, so
 * pressing the last button again after a crash finishes the same account.
 */

import { isTemplateId, TEMPLATE_IDS, templateById } from "@saldima/gnucash";

import { escapeHtml, isValidMasterKey, newSessionToken, sha256Hex } from "./auth.ts";
import {
  alreadyJoinedEmail,
  CREATE_EMAIL_CODE_TABLES,
  checkEmailCode,
  issueEmailCode,
  signupCodeEmail,
  validCodeEmail,
} from "./data-access/email-codes.ts";
import {
  CREATE_SIGNUP_TABLES,
  deleteSignup,
  insertSignup,
  readSignup,
  rememberTenant,
  type SignupRow,
  tenantsWithEmail,
  updateSignup,
} from "./data-access/signups.ts";
import { type EmailEnv, smtpEmailPort } from "./email/port.ts";
import { passkeyRpId } from "./passkeys.ts";
import {
  hostClaimer,
  type ProvisionBookEnv,
  type ProvisionKv,
  provisionTenant,
  randomTenantId,
  TenantExistsError,
} from "./provision.ts";
import { signupAddress } from "./signup.ts";
import {
  challengeIsGenuine,
  mintChallenge,
  type NewPasskey,
  PasskeyError,
  verifyNewPasskey,
} from "./webauthn.ts";

export const SIGNUP_PATH = "/oauth/signup/";
const SIGNUP_LIFETIME_MS = 60 * 60 * 1000;
const ADDRESS_TRIES = 5;

type Sql = Parameters<typeof readSignup>[0];

export interface SignupEnv extends EmailEnv, ProvisionBookEnv {
  readonly KV: ProvisionKv;
  readonly MASTER_KEY?: string;
  readonly PASSKEY_RP_ID?: string;
  readonly TENANT_DOMAIN?: string;
  readonly TENANT_SUFFIX?: string;
}

export interface NewAccount {
  readonly tenantId: string;
  readonly host: string;
  readonly userId: string;
  readonly email: string;
  readonly bookName: string;
  /** Just made here, so nothing is paid yet. */
  readonly isNew?: boolean;
}

export interface OwnedBook {
  readonly tenantId: string;
  readonly host: string;
  readonly name: string;
}

export interface SignupHost {
  /** The refusal for an authorize request that is not valid, else null. */
  refuseRequest(origin: string, search: string): Response | null;
  /** Books this address already owns. */
  booksForEmail(email: string): Promise<readonly OwnedBook[]>;
  /** A secret-gated call to one book. */
  askBook(book: OwnedBook, path: string, body: object): Promise<Response>;
  /** Continues the authorize request as the new owner. */
  finish(origin: string, search: string, account: NewAccount): Promise<Response>;
  page(title: string, body: string): Response;
}

const LOST = "That page has expired. Start again.";

export class SignupFlow {
  constructor(
    private readonly sql: Sql,
    private readonly env: SignupEnv,
    private readonly host: SignupHost,
  ) {
    for (const statement of [...CREATE_EMAIL_CODE_TABLES, ...CREATE_SIGNUP_TABLES]) {
      sql.exec(statement);
    }
  }

  /** Step one. `search` is the authorize request this sign-up interrupts. */
  startPage(search: string, error = "", email = ""): Response {
    const params = new URLSearchParams(search);
    params.delete("screen_hint");
    return this.step(
      1,
      "Create your account",
      error,
      `<form method="post" action="${SIGNUP_PATH}email${escapeHtml(search)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" maxlength="254" required value="${escapeHtml(email)}">
<div class="actions"><button type="submit">Continue</button></div>
</form>
<p>Already have an account? <a href="/oauth/authorize?${escapeHtml(params.toString())}">Sign in</a></p>`,
    );
  }

  /** Answers every POST under `SIGNUP_PATH`. The caller has checked the origin. */
  async handle(
    url: URL,
    body: Record<string, unknown>,
    ip: string,
    nowMs: number,
  ): Promise<Response> {
    if (!isValidMasterKey(this.env.MASTER_KEY)) {
      return new Response("Sign-up is not configured.", { status: 503 });
    }
    const field = (name: string) => {
      const value = body[name];
      return typeof value === "string" ? value.trim() : "";
    };
    const action = url.pathname.slice(SIGNUP_PATH.length);
    if (action === "email") {
      const refused = this.host.refuseRequest(url.origin, url.search);
      if (refused) return refused;
      return this.start(url.search, field("email").toLowerCase(), ip, nowMs);
    }
    const flow = field("flow");
    const flowHash = await sha256Hex(flow);
    const signup = flow ? readSignup(this.sql, flowHash, nowMs) : null;
    if (action === "passkey-options") return this.options(signup, url, nowMs);
    if (!signup) return this.startOver();
    switch (action) {
      case "resend":
        return signup.verified
          ? this.businessPage(flow, signup)
          : this.sendCode(flow, signup, ip, nowMs);
      case "code":
        return this.code(flow, signup, field("code"), nowMs);
      case "business":
        return this.business(flow, signup, field("name"), field("template"));
      case "passkey":
        return this.passkey(flow, signup, url, body, nowMs);
      default:
        return new Response("Not found", { status: 404 });
    }
  }

  // MARK: - Pages

  private step(step: number, title: string, error: string, form: string): Response {
    return this.host.page(
      title,
      `<p class="muted">Step ${step} of 3</p>
<h1>${escapeHtml(title)}</h1>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
${form}`,
    );
  }

  private startOver(): Response {
    return this.host.page(
      "Start again",
      `<h1>Start again</h1><p>${LOST} Go back to the app you came from and choose Create account.</p>`,
    );
  }

  private codePage(flow: string, signup: SignupRow, error = ""): Response {
    const hidden = `<input type="hidden" name="flow" value="${escapeHtml(flow)}">`;
    // The same words whether or not the address has an account.
    return this.step(
      1,
      "Enter the code",
      error,
      `<p>We emailed <strong>${escapeHtml(signup.email)}</strong>. If you're new here, the email has a 6-digit code.</p>
<form method="post" action="${SIGNUP_PATH}code">${hidden}
<label for="code">6-digit code</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required autofocus>
<div class="actions"><button type="submit">Continue</button></div>
</form>
<form method="post" action="${SIGNUP_PATH}resend">${hidden}
<div class="actions"><button type="submit" class="secondary">Send another email</button></div>
</form>
<p><a href="/oauth/authorize${escapeHtml(signup.search)}">Use a different email</a></p>`,
    );
  }

  private businessPage(flow: string, signup: SignupRow, error = ""): Response {
    const chosen = signup.template ?? "small-business";
    // Businesses first: most people joining here keep books for one.
    const ids = [
      ...TEMPLATE_IDS.filter((id) => id !== "personal"),
      "personal" as const,
    ];
    const options = ids
      .map(
        (id) =>
          `<option value="${id}"${id === chosen ? " selected" : ""}>${escapeHtml(templateById(id).name)}</option>`,
      )
      .join("");
    return this.step(
      2,
      "About your business",
      error,
      `<form method="post" action="${SIGNUP_PATH}business">
<input type="hidden" name="flow" value="${escapeHtml(flow)}">
<label for="name">Business name</label>
<input id="name" name="name" autocomplete="organization" maxlength="60" required value="${escapeHtml(signup.bookName ?? "")}">
<label for="template">Type of business</label>
<select id="template" name="template">${options}</select>
<p class="muted">This picks your starting list of accounts. You can change any of it later.</p>
<div class="actions"><button type="submit">Continue</button></div>
</form>`,
    );
  }

  private passkeyPage(flow: string, error = ""): Response {
    return this.step(
      3,
      "Sign in with your face or fingerprint",
      error,
      `<p>Create a passkey. There is no password to remember, and it also signs you in to Saldima from ChatGPT, Claude and the web.</p>
<form id="passkey-signup" method="post" action="${SIGNUP_PATH}passkey" data-options="${SIGNUP_PATH}passkey-options">
<input type="hidden" name="flow" value="${escapeHtml(flow)}">
<div class="actions"><button type="submit">Create passkey</button></div>
<p id="passkey-signup-status" role="status"></p>
</form>
<p class="muted">By continuing you agree to the <a href="https://saldima.com/terms" target="_blank" rel="noopener">Terms</a> and <a href="https://saldima.com/privacy" target="_blank" rel="noopener">Privacy Policy</a>.</p>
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
    insertSignup(this.sql, flowHash, search, email, nowMs, nowMs + SIGNUP_LIFETIME_MS);
    const signup = readSignup(this.sql, flowHash, nowMs);
    return signup ? this.sendCode(flow, signup, ip, nowMs) : this.startOver();
  }

  private async sendCode(
    flow: string,
    signup: SignupRow,
    ip: string,
    nowMs: number,
  ): Promise<Response> {
    const { email, flowHash } = signup;
    const code = await issueEmailCode(this.sql, this.env.MASTER_KEY ?? "", {
      flowHash,
      purpose: "signup",
      email,
      ip,
      nowMs,
    });
    if (!code) {
      return this.codePage(
        flow,
        signup,
        "We've sent several emails already. Check your inbox and spam folder, or try again in an hour.",
      );
    }
    const joined = (await this.host.booksForEmail(email)).length > 0;
    const sender = smtpEmailPort(this.env);
    try {
      if (!sender) throw new Error("no email sender is configured");
      await sender.send({
        to: email,
        ...(joined ? alreadyJoinedEmail() : signupCodeEmail(code)),
      });
    } catch (error) {
      console.error("signup_email_failed", error);
      return this.startPage(
        signup.search,
        "We couldn't send the email just now. Try again in a minute.",
        email,
      );
    }
    return this.codePage(flow, signup);
  }

  private async code(
    flow: string,
    signup: SignupRow,
    code: string,
    nowMs: number,
  ): Promise<Response> {
    // Reloading the next page posts the same code again.
    if (signup.verified) return this.businessPage(flow, signup);
    const result = await checkEmailCode(this.sql, this.env.MASTER_KEY ?? "", {
      flowHash: signup.flowHash,
      purpose: "signup",
      code,
      nowMs,
    });
    if (result === "retry") {
      return this.codePage(flow, signup, "That code isn't right. Try again.");
    }
    if (result === "ended") {
      return this.codePage(
        flow,
        signup,
        "That code has expired or was tried too many times. Send another email.",
      );
    }
    updateSignup(this.sql, signup.flowHash, { verified: 1 });
    return this.businessPage(flow, signup);
  }

  private business(
    flow: string,
    signup: SignupRow,
    name: string,
    template: string,
  ): Response {
    if (!signup.verified) return this.codePage(flow, signup);
    const bookName = name.replace(/\s+/g, " ").slice(0, 60);
    if (!bookName || !isTemplateId(template)) {
      return this.businessPage(flow, signup, "Enter your business name.");
    }
    updateSignup(this.sql, signup.flowHash, { book_name: bookName, template });
    return this.passkeyPage(flow);
  }

  private async options(
    signup: SignupRow | null,
    url: URL,
    nowMs: number,
  ): Promise<Response> {
    if (!signup?.verified || !signup.bookName) {
      return Response.json({ error: LOST }, { status: 400 });
    }
    const userHandle = signup.userHandle ?? (await newSessionToken());
    if (!signup.userHandle) {
      updateSignup(this.sql, signup.flowHash, { user_handle: userHandle });
    }
    return Response.json(
      {
        challenge: await mintChallenge(
          this.env.MASTER_KEY ?? "",
          `signup:${signup.flowHash}`,
          nowMs,
        ),
        rpId: passkeyRpId(url.hostname, this.env.PASSKEY_RP_ID),
        userHandle,
        userName: signup.email,
        existing: [],
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  private async passkey(
    flow: string,
    signup: SignupRow,
    url: URL,
    body: Record<string, unknown>,
    nowMs: number,
  ): Promise<Response> {
    if (!signup.verified) return this.codePage(flow, signup);
    if (!signup.bookName) return this.businessPage(flow, signup);
    const again = (message: string) => this.passkeyPage(flow, message);
    const challenge = typeof body.challenge === "string" ? body.challenge : "";
    const purpose = `signup:${signup.flowHash}`;
    const key = this.env.MASTER_KEY ?? "";
    if (
      !signup.userHandle ||
      !(await challengeIsGenuine(key, purpose, challenge, nowMs))
    ) {
      return again("That took too long. Try again.");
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
      console.error("signup_passkey_refused", error.message);
      return again("That passkey could not be created. Try again.");
    }
    let account: NewAccount | null;
    try {
      account = await this.createAccount(signup, signup.userHandle, passkey, nowMs);
    } catch (error) {
      console.error("signup_provision_failed", error);
      return again("We couldn't finish setting up your book. Try again.");
    }
    if (!account) {
      return this.startPage(
        signup.search,
        "That address already has an account. Sign in instead.",
        signup.email,
      );
    }
    const done = await this.host.finish(url.origin, signup.search, account);
    // Kept if anything above failed, so the same button can be pressed again.
    if (done.status < 400) deleteSignup(this.sql, signup.flowHash);
    return done;
  }

  /** Null when the address gained an account since the code was sent. */
  private async createAccount(
    signup: SignupRow,
    userHandle: string,
    passkey: NewPasskey,
    nowMs: number,
  ): Promise<NewAccount | null> {
    const { email, flowHash } = signup;
    const bookName = signup.bookName ?? "";
    const known = (await this.host.booksForEmail(email)).map((book) => book.tenantId);
    // Read again after waiting, and settle the ids without waiting: a second
    // press of the button joins the first instead of starting another account.
    const latest = readSignup(this.sql, flowHash, nowMs) ?? signup;
    const tenantId = latest.tenantId ?? randomTenantId();
    const userId = latest.userId ?? crypto.randomUUID().replaceAll("-", "");
    const billingToken = latest.billingToken ?? crypto.randomUUID();
    let address = latest.address ?? signupAddress(bookName);
    const joined = [...known, ...tenantsWithEmail(this.sql, email)];
    if (joined.some((id) => id !== tenantId)) return null;
    updateSignup(this.sql, flowHash, {
      tenant_id: tenantId,
      user_id: userId,
      billing_token: billingToken,
      address,
    });

    const provisionBook = async () => {
      const response = await this.env.BOOK.get(
        this.env.BOOK.idFromName(tenantId),
      ).fetch(
        new Request("https://book.internal/internal/app-signup", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.env.PROVISION_SECRET ?? ""}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            userId,
            email,
            bookName,
            template: signup.template,
            userHandle,
            passkey,
            billingToken,
            tenantId,
          }),
        }),
      );
      if (!response.ok) throw new Error(`Book setup failed (${response.status})`);
      return { setupToken: "" };
    };
    for (let attempt = 1; ; attempt += 1) {
      try {
        const { host } = await provisionTenant(
          {
            kv: this.env.KV,
            provisionBook,
            claimHost: hostClaimer(this.env),
            domain: this.env.TENANT_DOMAIN ?? "saldima.com",
            suffix: this.env.TENANT_SUFFIX ?? "",
          },
          { name: address, email, plan: "app", tenantId },
        );
        // KV can go on saying "not found" for a minute; this copy cannot.
        rememberTenant(this.sql, { tenantId, host, name: bookName, email }, nowMs);
        await this.env.KV.put(
          `passkey:${userHandle}`,
          JSON.stringify({ tenantId, host, userId }),
        );
        return { tenantId, host, userId, email, bookName, isNew: true };
      } catch (error) {
        if (!(error instanceof TenantExistsError) || attempt >= ADDRESS_TRIES) {
          throw error;
        }
        address = signupAddress(bookName);
        updateSignup(this.sql, flowHash, { address });
      }
    }
  }
}
