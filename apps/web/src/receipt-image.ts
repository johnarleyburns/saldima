// SPDX-License-Identifier: AGPL-3.0-only

export type ReceiptImageType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/** What the bytes really are, whatever the file name or sender says. */
export function sniffReceiptImage(bytes: Uint8Array): ReceiptImageType | null {
  const starts = (signature: readonly number[], at = 0): boolean =>
    signature.every((byte, index) => bytes[at + index] === byte);
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  return null;
}

/**
 * The storage path of a transaction's receipt image, or `null` when its link
 * is not one of ours: GnuCash lets that field hold any address or file name,
 * and nothing but a path `ReceiptStore.save` made may be read from storage.
 */
export function receiptPath(docLink: string | null | undefined): string | null {
  return docLink && /^receipts\/[0-9a-f-]{36}\.[a-z0-9]{1,5}$/.test(docLink)
    ? docLink
    : null;
}
