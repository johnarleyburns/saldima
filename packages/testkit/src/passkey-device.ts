// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A stand-in for a phone's passkeys: it makes the same bytes a browser would
 * hand us, signed with a real key, and lets a test spoil any part of them.
 */

const encoder = new TextEncoder();

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

function join(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

const fromJwk = (value: string | undefined): Uint8Array =>
  Uint8Array.from(
    atob((value ?? "").replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.charCodeAt(0),
  );

/** CBOR for the few shapes a passkey needs. */
type Value = number | string | Uint8Array | ReadonlyArray<readonly [Value, Value]>;
export function cbor(value: Value): Uint8Array<ArrayBuffer> {
  const head = (major: number, size: number) => {
    const top = major << 5;
    if (size < 24) return new Uint8Array([top | size]);
    if (size < 256) return new Uint8Array([top | 24, size]);
    return new Uint8Array([top | 25, size >> 8, size & 255]);
  };
  if (typeof value === "number")
    return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === "string") {
    const bytes = encoder.encode(value);
    return join(head(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return join(head(2, value.length), value);
  const pairs = value as ReadonlyArray<readonly [Value, Value]>;
  return join(head(5, pairs.length), ...pairs.flat().map((item) => cbor(item)));
}

function der(raw: Uint8Array): Uint8Array {
  const integer = (part: Uint8Array) => {
    let from = 0;
    while (from < part.length - 1 && part[from] === 0) from += 1;
    const digits = part.subarray(from);
    const body = (digits[0] ?? 0) & 0x80 ? join(new Uint8Array(1), digits) : digits;
    return join(new Uint8Array([2, body.length]), body);
  };
  const both = join(integer(raw.subarray(0, 32)), integer(raw.subarray(32)));
  return join(new Uint8Array([0x30, both.length]), both);
}

export interface PasskeyOptions {
  readonly challenge: string;
  readonly origin: string;
  readonly rpId: string;
  /** User present (1), verified (4), backed up (16). */
  readonly flags?: number;
  readonly counter?: number;
  readonly type?: string;
  readonly crossOrigin?: boolean;
}

export async function passkeyDevice(algorithm: "ES256" | "RS256" = "ES256") {
  const keys = (await crypto.subtle.generateKey(
    algorithm === "ES256"
      ? { name: "ECDSA", namedCurve: "P-256" }
      : {
          name: "RSASSA-PKCS1-v1_5",
          hash: "SHA-256",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
        },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  const cose: Array<readonly [Value, Value]> =
    algorithm === "ES256"
      ? [
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, fromJwk(jwk.x)],
          [-3, fromJwk(jwk.y)],
        ]
      : [
          [1, 3],
          [3, -257],
          [-1, fromJwk(jwk.n)],
          [-2, fromJwk(jwk.e)],
        ];
  const id = crypto.getRandomValues(new Uint8Array(20));

  const clientData = (type: string, options: PasskeyOptions) =>
    encoder.encode(
      JSON.stringify({
        type: options.type ?? type,
        challenge: options.challenge,
        origin: options.origin,
        crossOrigin: options.crossOrigin ?? false,
      }),
    );
  const authenticatorData = async (options: PasskeyOptions, extraFlags = 0) => {
    const tail = new Uint8Array(5);
    tail[0] = (options.flags ?? 0b10101) | extraFlags;
    new DataView(tail.buffer).setUint32(1, options.counter ?? 0);
    const rpIdHash = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(options.rpId),
    );
    return join(new Uint8Array(rpIdHash), tail);
  };

  return {
    credentialId: base64Url(id),
    async create(options: PasskeyOptions, key: Uint8Array = cbor(cose)) {
      const data = join(
        await authenticatorData(options, 0x40),
        new Uint8Array(16),
        new Uint8Array([0, id.length]),
        id,
        key,
      );
      return {
        clientDataJSON: base64Url(clientData("webauthn.create", options)),
        attestationObject: base64Url(
          cbor([
            ["fmt", "none"],
            ["attStmt", []],
            ["authData", data],
          ]),
        ),
      };
    },
    async get(options: PasskeyOptions) {
      const client = clientData("webauthn.get", options);
      const data = await authenticatorData(options);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", client));
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          algorithm === "ES256"
            ? { name: "ECDSA", hash: "SHA-256" }
            : { name: "RSASSA-PKCS1-v1_5" },
          keys.privateKey,
          join(data, hash),
        ),
      );
      return {
        clientDataJSON: base64Url(client),
        authenticatorData: base64Url(data),
        signature: base64Url(algorithm === "ES256" ? der(raw) : raw),
      };
    },
  };
}
