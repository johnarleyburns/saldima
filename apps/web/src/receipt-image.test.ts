// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { receiptPath, sniffReceiptImage } from "./receipt-image.ts";

describe("receipt images", () => {
  it("knows an image by its first bytes", () => {
    const text = (value: string) => new TextEncoder().encode(value);
    expect(sniffReceiptImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image/jpeg",
    );
    expect(
      sniffReceiptImage(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe("image/png");
    expect(sniffReceiptImage(text("GIF89a"))).toBe("image/gif");
    expect(sniffReceiptImage(text("RIFF....WEBPVP8 "))).toBe("image/webp");
    for (const other of ["<svg onload=alert(1)>", "RIFF....WAVE", "%PDF-1.7", ""]) {
      expect(sniffReceiptImage(text(other)), other).toBeNull();
    }
  });

  it("accepts only paths our own store makes", () => {
    const ours = "receipts/3f2a9c1e-0000-4000-8000-123456789abc.jpg";
    expect(receiptPath(ours)).toBe(ours);
    for (const link of [
      null,
      "",
      "https://example.com/receipts/a.jpg",
      "receipts/../2026-01-01-abc.gnucash.gz.enc",
      "receipts/../../other-book/receipts/a.jpg",
      "../receipts/3f2a9c1e-0000-4000-8000-123456789abc.jpg",
      "file:///home/me/receipt.jpg",
    ]) {
      expect(receiptPath(link), String(link)).toBeNull();
    }
  });
});
