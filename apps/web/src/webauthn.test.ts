// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";

import { cbor, passkeyDevice } from "../../../packages/testkit/src/passkey-device.ts";
import { base64UrlToBytes, bytesToBase64Url } from "./auth.ts";
import {
  CHALLENGE_SECONDS,
  challengeIsGenuine,
  derToRawSignature,
  mintChallenge,
  PasskeyError,
  verifyNewPasskey,
  verifyPasskey,
} from "./webauthn.ts";

const KEY = btoa("unit-test-master-key-of-32-bytes!".slice(0, 32));
const OTHER_KEY = btoa("another-test-master-key-32-bytes".slice(0, 32));
const NOW = 1_780_000_000_000;
const place = {
  challenge: "Y2hhbGxlbmdl",
  origin: "https://mcp.saldima.com",
  rpId: "saldima.com",
};
const expected = {
  challenge: place.challenge,
  origins: ["https://saldima.com", "https://mcp.saldima.com"],
  rpId: "saldima.com",
};

describe("challenges", () => {
  it("are different each time and last five minutes", async () => {
    const challenge = await mintChallenge(KEY, "signin", NOW);
    expect(await mintChallenge(KEY, "signin", NOW)).not.toBe(challenge);
    const at = (ms: number) => challengeIsGenuine(KEY, "signin", challenge, ms);
    expect(await at(NOW)).toBe(true);
    expect(await at(NOW + CHALLENGE_SECONDS * 1000 - 1)).toBe(true);
    expect(await at(NOW + CHALLENGE_SECONDS * 1000)).toBe(false);
  });

  it("are refused if altered, respelled, or made for something else", async () => {
    const challenge = await mintChallenge(KEY, "signin", NOW);
    expect(await challengeIsGenuine(KEY, "register", challenge, NOW)).toBe(false);
    expect(await challengeIsGenuine(OTHER_KEY, "signin", challenge, NOW)).toBe(false);
    for (const position of [0, 17, 51]) {
      const bytes = base64UrlToBytes(challenge);
      bytes[position] = (bytes[position] ?? 0) ^ 1;
      const altered = bytesToBase64Url(bytes);
      expect(await challengeIsGenuine(KEY, "signin", altered, NOW)).toBe(false);
    }
    // 52 bytes leave four unused bits in the last letter: change only those.
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = letters.indexOf(challenge.at(-1) ?? "");
    const respelled = challenge.slice(0, -1) + letters[last ^ 1];
    for (const bad of ["", "nonsense", `${challenge}=`, `${challenge}A`, respelled]) {
      expect(await challengeIsGenuine(KEY, "signin", bad, NOW), bad).toBe(false);
    }
  });
});

describe.each(["ES256", "RS256"] as const)("a passkey using %s", (algorithm) => {
  it("is added, then signs in", async () => {
    const device = await passkeyDevice(algorithm);
    const added = await verifyNewPasskey(await device.create(place), expected);
    expect(added.credentialId).toBe(device.credentialId);
    expect(added).toMatchObject({ counter: 0, backedUp: true });
    expect(JSON.parse(added.publicKey)).not.toHaveProperty("d");
    // Many times, so both short and padded DER numbers are met.
    for (let round = 0; round < 40; round += 1) {
      const signedIn = await verifyPasskey(await device.get(place), added, expected);
      expect(signedIn).toEqual({ counter: 0 });
    }
  });

  it("is refused when another key signed", async () => {
    const [mine, theirs] = [
      await passkeyDevice(algorithm),
      await passkeyDevice(algorithm),
    ];
    const added = await verifyNewPasskey(await mine.create(place), expected);
    await expect(
      verifyPasskey(await theirs.get(place), added, expected),
    ).rejects.toThrow("bad signature");
  });
});

describe("what is refused, adding and signing in alike", () => {
  it.each([
    ["wrong origin", { origin: "https://saldima.com.evil.example" }],
    ["wrong origin", { origin: "http://mcp.saldima.com" }],
    ["wrong rp id", { rpId: "evil.example" }],
    ["wrong challenge", { challenge: "b3RoZXI" }],
    ["wrong type", { type: "payment.get" }],
    ["framed by another site", { crossOrigin: true }],
    ["user not verified", { flags: 0b00001 }],
    ["user not present", { flags: 0b00100 }],
  ])("%s: %o", async (reason, change) => {
    const device = await passkeyDevice();
    const added = await verifyNewPasskey(await device.create(place), expected);
    const spoiled = { ...place, ...change };
    await expect(
      verifyNewPasskey(await device.create(spoiled), expected),
    ).rejects.toThrow(reason);
    await expect(
      verifyPasskey(await device.get(spoiled), added, expected),
    ).rejects.toThrow(reason);
  });

  it("swaps an answer to one question for the other", async () => {
    const device = await passkeyDevice();
    const added = await verifyNewPasskey(await device.create(place), expected);
    const asCreate = await device.get({ ...place, type: "webauthn.create" });
    await expect(verifyPasskey(asCreate, added, expected)).rejects.toThrow(
      "wrong type",
    );
  });

  it("a counter that stands still or goes back", async () => {
    const device = await passkeyDevice();
    const added = await verifyNewPasskey(
      await device.create({ ...place, counter: 5 }),
      expected,
    );
    const at = async (counter: number) =>
      verifyPasskey(await device.get({ ...place, counter }), added, expected);
    expect(await at(6)).toEqual({ counter: 6 });
    for (const counter of [5, 4, 0]) {
      await expect(at(counter)).rejects.toThrow("counter went backwards");
    }
  });

  it("any changed byte of what was signed", async () => {
    const device = await passkeyDevice();
    const added = await verifyNewPasskey(await device.create(place), expected);
    const answer = await device.get(place);
    const data = base64UrlToBytes(answer.authenticatorData);
    data[36] = (data[36] ?? 0) ^ 1;
    await expect(
      verifyPasskey(
        { ...answer, authenticatorData: bytesToBase64Url(data) },
        added,
        expected,
      ),
    ).rejects.toThrow("bad signature");
  });

  it("keys we do not support, and malformed input of every size", async () => {
    const device = await passkeyDevice();
    for (const key of [
      cbor([
        [1, 1],
        [3, -8],
      ]),
      cbor([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(32)],
        [-3, new Uint8Array(32)],
      ]),
      cbor([
        [1, 3],
        [3, -257],
        [-1, new Uint8Array(128).fill(255)],
        [-2, new Uint8Array([1, 0, 1])],
      ]),
    ]) {
      await expect(
        verifyNewPasskey(await device.create(place, key), expected),
      ).rejects.toThrow(/key/);
    }
    const good = await device.create(place);
    const whole = base64UrlToBytes(good.attestationObject);
    for (let size = 1; size < whole.length; size += 1) {
      const cut = bytesToBase64Url(whole.slice(0, size));
      await expect(
        verifyNewPasskey({ ...good, attestationObject: cut }, expected),
      ).rejects.toBeInstanceOf(PasskeyError);
    }
    for (const bad of [undefined, null, 7, "", "not base64!", "A".repeat(20_000)]) {
      await expect(
        verifyNewPasskey({ ...good, clientDataJSON: bad }, expected),
      ).rejects.toThrow(/client data/);
    }
  });

  it("signatures that are not two numbers", () => {
    for (const bytes of [
      [],
      [0x30, 0],
      [0x30, 6, 2, 1, 1, 2, 1],
      [0x30, 6, 2, 1, 1, 3, 1, 1],
      [0x30, 7, 2, 1, 1, 2, 1, 1, 0],
    ]) {
      expect(() => derToRawSignature(new Uint8Array(bytes))).toThrow("malformed");
    }
    const small = derToRawSignature(new Uint8Array([0x30, 6, 2, 1, 7, 2, 1, 9]));
    expect([small[31], small[63], small.length]).toEqual([7, 9, 64]);
  });
});
