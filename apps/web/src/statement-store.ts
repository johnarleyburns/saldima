// SPDX-License-Identifier: AGPL-3.0-only

import { decryptBookBytes, encryptBookBytes } from "./book-encryption.ts";
import type { R2BucketLike } from "./ports/cloudflare-r2.ts";

function objectKey(tenantId: string, bookId: string, relativePath: string): string {
  return `tenants/${tenantId}/books/${bookId}/${relativePath}`;
}

/**
 * Original bank/card statement files uploaded for transaction import.
 * Encrypted at rest exactly like receipts and book snapshots (generic
 * per-tenant AES-256-GCM bytes), so the General Journal can link back to
 * the exact statement a transaction came from without ever storing a
 * plaintext upload.
 */
export class StatementStore {
  constructor(
    private readonly bucket: R2BucketLike,
    private readonly tenantId: string,
    private readonly masterKey: string,
  ) {}

  async save(bookId: string, bytes: Uint8Array, extension: string): Promise<string> {
    const relativePath = `statements/${crypto.randomUUID()}.${extension}`;
    const encrypted = await encryptBookBytes(this.masterKey, this.tenantId, bytes);
    await this.bucket.put(objectKey(this.tenantId, bookId, relativePath), encrypted, {
      httpMetadata: { contentType: "application/octet-stream" },
    });
    return relativePath;
  }

  async load(bookId: string, relativePath: string): Promise<Uint8Array | null> {
    const object = await this.bucket.get(
      objectKey(this.tenantId, bookId, relativePath),
    );
    if (!object) return null;
    const encrypted = new Uint8Array(await object.arrayBuffer());
    return decryptBookBytes(this.masterKey, this.tenantId, encrypted);
  }
}
