// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The browser's side of passkeys, bundled to `/passkey.js`. Adding one: ask for a
 * challenge, let the device make the key, send back the public half. Signing in:
 * the same, but the answer goes back as an ordinary form post, so the server's
 * redirects and pages work as they do for a password.
 */

function toBase64Url(buffer: ArrayBuffer): string {
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

interface AddOptions {
  readonly challenge: string;
  readonly rpId: string;
  readonly userHandle: string;
  readonly userName: string;
  readonly existing: readonly string[];
}

async function send(path: string, body: object): Promise<unknown> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const reply = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(reply.error ?? "Something went wrong. Try again.");
  return reply;
}

function explain(error: unknown): string {
  if (!(error instanceof Error)) return "Something went wrong. Try again.";
  if (error.name === "NotAllowedError") return "No passkey was added. Try again.";
  if (error.name === "InvalidStateError") {
    return "This device already has a passkey for your account.";
  }
  return error.message;
}

/** Has the device make a passkey and returns the public half, ready to post. */
async function createPasskey(options: AddOptions): Promise<Record<string, string>> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: fromBase64Url(options.challenge),
      rp: { id: options.rpId, name: "Saldima" },
      user: {
        id: fromBase64Url(options.userHandle),
        name: options.userName,
        displayName: options.userName,
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      excludeCredentials: options.existing.map((id) => ({
        type: "public-key",
        id: fromBase64Url(id),
      })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was added. Try again.");
  const answer = credential.response as AuthenticatorAttestationResponse;
  return {
    challenge: options.challenge,
    clientDataJSON: toBase64Url(answer.clientDataJSON),
    attestationObject: toBase64Url(answer.attestationObject),
  };
}

/** Posts `fields` as if they had been typed into the form. */
function submitWith(form: HTMLFormElement, fields: Record<string, string>): void {
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  }
  form.submit();
}

async function addPasskey(form: HTMLFormElement): Promise<void> {
  const field = (name: string) => String(new FormData(form).get(name) ?? "");
  const options = (await send("/app/settings/passkeys/options", {
    password: field("password"),
  })) as AddOptions;
  await send("/app/settings/passkeys", {
    name: field("name"),
    ...(await createPasskey(options)),
  });
}

const form = document.querySelector<HTMLFormElement>("#passkey-add");
const statusLine = document.querySelector<HTMLElement>("#passkey-status");
const button = form?.querySelector("button");
if (form && statusLine && button) {
  if (!window.PublicKeyCredential) {
    button.disabled = true;
    statusLine.textContent = "This browser does not support passkeys.";
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    button.disabled = true;
    statusLine.textContent = "Follow the steps on your device…";
    try {
      await addPasskey(form);
      window.location.assign("/app/settings/passkeys?added=1");
    } catch (error) {
      statusLine.textContent = explain(error);
      button.disabled = false;
    }
  });
}

async function signIn(form: HTMLFormElement): Promise<void> {
  const { challenge, rpId } = (await send(form.dataset.challenge ?? "", {})) as {
    challenge: string;
    rpId: string;
  };
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: fromBase64Url(challenge),
      rpId,
      userVerification: "required",
    },
  })) as PublicKeyCredential | null;
  const answer = credential?.response as AuthenticatorAssertionResponse | undefined;
  if (!credential || !answer?.userHandle) {
    throw new Error("No passkey was used. Try again, or use your password.");
  }
  submitWith(form, {
    challenge,
    credentialId: credential.id,
    userHandle: toBase64Url(answer.userHandle),
    clientDataJSON: toBase64Url(answer.clientDataJSON),
    authenticatorData: toBase64Url(answer.authenticatorData),
    signature: toBase64Url(answer.signature),
  });
}

const signInForm = document.querySelector<HTMLFormElement>("#passkey-signin");
const signInStatus = document.querySelector<HTMLElement>("#passkey-signin-status");
const signInButton = signInForm?.querySelector("button");
if (signInForm && signInStatus && signInButton && window.PublicKeyCredential) {
  signInForm.hidden = false;
  signInForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    signInButton.disabled = true;
    signInStatus.textContent = "Follow the steps on your device…";
    try {
      await signIn(signInForm);
    } catch (error) {
      signInStatus.textContent =
        error instanceof Error && error.name !== "NotAllowedError"
          ? error.message
          : "No passkey was used. Try again, or use your password.";
      signInButton.disabled = false;
    }
  });
  // Coming back with the Back button restores the page as it was left.
  window.addEventListener("pageshow", () => {
    signInButton.disabled = false;
    signInStatus.textContent = "";
  });
}

const signUpForm = document.querySelector<HTMLFormElement>("#passkey-signup");
const signUpStatus = document.querySelector<HTMLElement>("#passkey-signup-status");
const signUpButton = signUpForm?.querySelector("button");
if (signUpForm && signUpStatus && signUpButton) {
  if (!window.PublicKeyCredential) {
    signUpButton.disabled = true;
    signUpStatus.textContent =
      "This browser does not support passkeys. Try Safari or Chrome, up to date.";
  }
  signUpForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    signUpButton.disabled = true;
    signUpStatus.textContent = "Follow the steps on your device…";
    try {
      const flow = String(new FormData(signUpForm).get("flow") ?? "");
      const options = await send(signUpForm.dataset.options ?? "", { flow });
      submitWith(signUpForm, await createPasskey(options as AddOptions));
      signUpStatus.textContent = "Setting up your book…";
    } catch (error) {
      signUpStatus.textContent = explain(error);
      signUpButton.disabled = false;
    }
  });
}
