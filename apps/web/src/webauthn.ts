// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Passkey checks (WebAuthn level 2), on WebCrypto alone. This module decides
 * whether a browser's answer is genuine; it stores nothing. The caller must
 * record each used challenge, look up the credential, and save the new counter.
 * See `docs/companion/SPEC.md` section 7.3.
 */

import {
  base64UrlToBytes,
  bytesToBase64Url,
  masterKeyBytes,
  timingSafeStringEqual,
} from "./auth.ts";

export const CHALLENGE_SECONDS = 5 * 60;

const ES256 = -7;
const RS256 = -257;
const MIN_RSA_BYTES = 256;
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_BACKED_UP = 0x10;
const FLAG_HAS_CREDENTIAL = 0x40;
const MAX_INPUT = 16 * 1024;

const encoder = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;

/** Why an answer was refused. For logs and tests; people see one message for all. */
export class PasskeyError extends Error {}

function refuse(reason: string): never {
  throw new PasskeyError(reason);
}

function decode(value: unknown, what: string): Bytes {
  if (typeof value !== "string" || !value || value.length > MAX_INPUT) {
    refuse(`${what} missing`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) refuse(`${what} malformed`);
  try {
    return new Uint8Array(base64UrlToBytes(value));
  } catch {
    return refuse(`${what} malformed`);
  }
}

const sha256 = async (bytes: Bytes): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

const sameBytes = (a: Bytes, b: Bytes): boolean =>
  timingSafeStringEqual(bytesToBase64Url(a), bytesToBase64Url(b));

// MARK: - Challenges

async function challengeSeal(
  masterKey: string,
  purpose: string,
  body: Bytes,
): Promise<Bytes> {
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(masterKeyBytes(masterKey)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = `saldima-passkey-challenge-v1\n${purpose}\n${bytesToBase64Url(body)}`;
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/**
 * A challenge that proves itself, so nothing is stored until it is used:
 * 16 random bytes, the expiry in seconds, and a seal over both. `purpose` keeps
 * a challenge made for one page from being accepted by another.
 */
export async function mintChallenge(
  masterKey: string,
  purpose: string,
  nowMs: number,
): Promise<string> {
  const body = new Uint8Array(20);
  crypto.getRandomValues(body.subarray(0, 16));
  new DataView(body.buffer).setUint32(16, Math.floor(nowMs / 1000) + CHALLENGE_SECONDS);
  const sealed = new Uint8Array(52);
  sealed.set(body);
  sealed.set(await challengeSeal(masterKey, purpose, body), 20);
  return bytesToBase64Url(sealed);
}

export async function challengeIsGenuine(
  masterKey: string,
  purpose: string,
  challenge: string,
  nowMs: number,
): Promise<boolean> {
  let sealed: Bytes;
  try {
    sealed = decode(challenge, "challenge");
  } catch {
    return false;
  }
  // Re-encoding rejects a second spelling of the same bytes, which would
  // otherwise slip past the caller's record of used challenges.
  if (sealed.length !== 52 || bytesToBase64Url(sealed) !== challenge) return false;
  const body = sealed.slice(0, 20);
  const expected = await challengeSeal(masterKey, purpose, body);
  if (!sameBytes(expected, sealed.slice(20))) return false;
  return new DataView(body.buffer).getUint32(16) > nowMs / 1000;
}

// MARK: - CBOR, only the parts a passkey uses

type Cbor = number | string | Bytes | boolean | null | Cbor[] | Map<Cbor, Cbor>;

function readCbor(bytes: Bytes, start: number, depth = 0): [Cbor, number] {
  if (depth > 6) refuse("cbor too deep");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (from: number, count: number) => {
    if (from + count > bytes.length) refuse("cbor cut short");
  };
  need(start, 1);
  const head = view.getUint8(start);
  const major = head >> 5;
  const small = head & 31;
  let at = start + 1;
  if (major === 7) {
    if (small === 20 || small === 21) return [small === 21, at];
    if (small === 22) return [null, at];
    return refuse("cbor type");
  }
  let size = small;
  if (small === 24) {
    need(at, 1);
    size = view.getUint8(at);
    at += 1;
  } else if (small === 25) {
    need(at, 2);
    size = view.getUint16(at);
    at += 2;
  } else if (small === 26) {
    need(at, 4);
    size = view.getUint32(at);
    at += 4;
  } else if (small > 26) refuse("cbor length");
  if (major === 0) return [size, at];
  if (major === 1) return [-1 - size, at];
  if (major === 2 || major === 3) {
    need(at, size);
    const slice = bytes.slice(at, at + size);
    return [major === 2 ? slice : new TextDecoder().decode(slice), at + size];
  }
  if (major !== 4 && major !== 5) refuse("cbor type");
  // Every item takes at least one byte, so a huge count is refused up front.
  need(at, size);
  const list: Cbor[] = [];
  const map = new Map<Cbor, Cbor>();
  for (let index = 0; index < size; index += 1) {
    const [first, next] = readCbor(bytes, at, depth + 1);
    at = next;
    if (major === 4) {
      list.push(first);
      continue;
    }
    const [value, after] = readCbor(bytes, at, depth + 1);
    at = after;
    if (map.has(first)) refuse("cbor repeats a key");
    map.set(first, value);
  }
  return [major === 4 ? list : map, at];
}

// MARK: - The parts both answers share

export interface ExpectedPasskey {
  readonly challenge: string;
  /** Exact origins, scheme and port included. */
  readonly origins: readonly string[];
  readonly rpId: string;
}

function checkClientData(
  raw: Bytes,
  type: "webauthn.create" | "webauthn.get",
  expected: ExpectedPasskey,
): void {
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as unknown;
    if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
    data = parsed as Record<string, unknown>;
  } catch {
    refuse("client data malformed");
  }
  if (data.type !== type) refuse("wrong type");
  if (
    typeof data.challenge !== "string" ||
    !timingSafeStringEqual(data.challenge, expected.challenge)
  ) {
    refuse("wrong challenge");
  }
  if (typeof data.origin !== "string" || !expected.origins.includes(data.origin)) {
    refuse("wrong origin");
  }
  if (data.crossOrigin === true) refuse("framed by another site");
}

async function readAuthenticatorData(data: Bytes, rpId: string) {
  if (data.length < 37) refuse("authenticator data cut short");
  const rpIdHash = await sha256(encoder.encode(rpId));
  if (!sameBytes(data.slice(0, 32), rpIdHash)) refuse("wrong rp id");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const flags = view.getUint8(32);
  if (!(flags & FLAG_USER_PRESENT)) refuse("user not present");
  if (!(flags & FLAG_USER_VERIFIED)) refuse("user not verified");
  return { flags, counter: view.getUint32(33) };
}

// MARK: - Adding a passkey

export interface NewPasskey {
  readonly credentialId: string;
  /** A public JWK as JSON; `verifyPasskey` reads it back. */
  readonly publicKey: string;
  readonly counter: number;
  readonly backedUp: boolean;
}

function publicJwk(cose: Cbor): JsonWebKey {
  if (!(cose instanceof Map)) return refuse("key malformed");
  const bytes = (label: number, size?: number): string => {
    const value = cose.get(label);
    if (!(value instanceof Uint8Array) || (size && value.length !== size)) {
      return refuse("key malformed");
    }
    return bytesToBase64Url(value);
  };
  if (cose.get(3) === ES256 && cose.get(1) === 2 && cose.get(-1) === 1) {
    return {
      kty: "EC",
      crv: "P-256",
      alg: "ES256",
      x: bytes(-2, 32),
      y: bytes(-3, 32),
    };
  }
  if (cose.get(3) === RS256 && cose.get(1) === 3) {
    const modulus = cose.get(-1);
    if (!(modulus instanceof Uint8Array) || modulus.length < MIN_RSA_BYTES) {
      return refuse("rsa key too short");
    }
    return { kty: "RSA", alg: "RS256", n: bytes(-1), e: bytes(-2) };
  }
  return refuse("key type not supported");
}

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

async function importPublicKey(jwk: JsonWebKey): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey(
      "jwk",
      jwk,
      jwk.kty === "EC" ? EC : RSA,
      false,
      ["verify"],
    );
  } catch {
    return refuse("key malformed");
  }
}

/** Checks a `navigator.credentials.create()` answer. Attestation is not used. */
export async function verifyNewPasskey(
  answer: { readonly clientDataJSON: unknown; readonly attestationObject: unknown },
  expected: ExpectedPasskey,
): Promise<NewPasskey> {
  checkClientData(
    decode(answer.clientDataJSON, "client data"),
    "webauthn.create",
    expected,
  );
  const [attestation] = readCbor(decode(answer.attestationObject, "attestation"), 0);
  const data = attestation instanceof Map ? attestation.get("authData") : null;
  if (!(data instanceof Uint8Array)) return refuse("authenticator data missing");
  const { flags, counter } = await readAuthenticatorData(data, expected.rpId);
  if (!(flags & FLAG_HAS_CREDENTIAL) || data.length < 55) refuse("credential missing");
  // 37: 16-byte authenticator model, 2-byte id length, id, then the key.
  const idLength = new DataView(data.buffer, data.byteOffset).getUint16(53);
  if (!idLength || idLength > 1023 || data.length < 55 + idLength) {
    refuse("credential id malformed");
  }
  const jwk = publicJwk(readCbor(data, 55 + idLength)[0]);
  await importPublicKey(jwk);
  return {
    credentialId: bytesToBase64Url(data.slice(55, 55 + idLength)),
    publicKey: JSON.stringify(jwk),
    counter,
    backedUp: (flags & FLAG_BACKED_UP) !== 0,
  };
}

// MARK: - Signing in

/** Passkeys sign in DER; WebCrypto wants the two 32-byte numbers side by side. */
export function derToRawSignature(der: Uint8Array): Bytes {
  const raw = new Uint8Array(64);
  let at = 2;
  if (der[0] !== 0x30 || der[1] !== der.length - 2) refuse("signature malformed");
  for (const end of [32, 64]) {
    const size = der[at + 1] ?? 0;
    const number = der.subarray(at + 2, at + 2 + size);
    if (der[at] !== 0x02 || size === 0 || number.length !== size) {
      refuse("signature malformed");
    }
    const digits = number[0] === 0 ? number.subarray(1) : number;
    if (digits.length > 32) refuse("signature malformed");
    raw.set(digits, end - digits.length);
    at += 2 + size;
  }
  if (at !== der.length) refuse("signature malformed");
  return raw;
}

/** Checks a `navigator.credentials.get()` answer and returns the counter to save. */
export async function verifyPasskey(
  answer: {
    readonly clientDataJSON: unknown;
    readonly authenticatorData: unknown;
    readonly signature: unknown;
  },
  stored: Pick<NewPasskey, "publicKey" | "counter">,
  expected: ExpectedPasskey,
): Promise<{ readonly counter: number }> {
  const clientData = decode(answer.clientDataJSON, "client data");
  const data = decode(answer.authenticatorData, "authenticator data");
  const signature = decode(answer.signature, "signature");
  checkClientData(clientData, "webauthn.get", expected);
  const { counter } = await readAuthenticatorData(data, expected.rpId);

  const jwk = JSON.parse(stored.publicKey) as JsonWebKey;
  const key = await importPublicKey(jwk);
  const signed = new Uint8Array(data.length + 32);
  signed.set(data);
  signed.set(await sha256(clientData), data.length);
  const genuine =
    jwk.kty === "EC"
      ? await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          derToRawSignature(signature),
          signed,
        )
      : await crypto.subtle.verify(RSA, key, signature, signed);
  if (!genuine) refuse("bad signature");
  // Synced passkeys always report 0. A counter that exists must only grow.
  if ((counter !== 0 || stored.counter !== 0) && counter <= stored.counter) {
    refuse("counter went backwards");
  }
  return { counter };
}
