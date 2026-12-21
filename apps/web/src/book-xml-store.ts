// SPDX-License-Identifier: AGPL-3.0-only

import {
  type BookSnapshot,
  GncXmlDocument,
  readBookDocument,
  readBookXmlChunks,
  writeGnuCashXml,
} from "@saldima/gnucash";
import type { BookBackupMirror } from "./book-backups.ts";
import { decryptBookBytes, encryptBookBytes } from "./book-encryption.ts";
import type { R2BucketLike } from "./ports/cloudflare-r2.ts";
import {
  bookXmlByteLength,
  SQLITE_BOOK_THRESHOLD_BYTES,
  SqliteBookDocument,
  type SqliteBookStore,
} from "./sqlite-book-store.ts";

/** How many past versions of a book are kept for rollback; older ones are pruned. */
const MAX_VERSIONS = 30;

function versionPrefix(tenantId: string, bookId: string): string {
  return `tenants/${tenantId}/books/${bookId}/`;
}

function versionKey(tenantId: string, bookId: string, now: string): string {
  const nonce = crypto.randomUUID();
  return `${versionPrefix(tenantId, bookId)}${now}_${nonce}.gnucash.gz.enc`;
}

/**
 * A version id is the key with the tenant/book prefix stripped off. Real
 * versions are always direct children of the book prefix (`versionKey`
 * never writes a `/` after it), so the timestamp part must not contain one:
 * other stores share this prefix under their own subdirectories
 * (`receipts/`, `vault-snapshots/`), and `VaultStore` takes its snapshot id
 * verbatim from a request, so a nested key like
 * `vault-snapshots/x_abc.gnucash.gz.enc` must never count as a version.
 */
function versionTimestamp(id: string): string | null {
  const match = id.match(/^([^/]+)_[0-9a-f-]+\.gnucash\.gz\.enc$/);
  return match?.[1] ?? null;
}

/**
 * Streams text chunks through `CompressionStream("gzip")` with real
 * backpressure (the source only pulls the next XML chunk when asked), so a
 * large book's XML is compressed as it is generated instead of first
 * materializing its 100+ MB XML string/byte array in the Durable Object.
 */
export function gzipTextChunks(chunks: Iterable<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = chunks[Symbol.iterator]();
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
    cancel() {
      iterator.return?.();
    },
  });
  return source.pipeThrough(
    new CompressionStream("gzip") as unknown as ReadableWritablePair<
      Uint8Array,
      Uint8Array
    >,
  );
}

async function gzipChunks(chunks: Iterable<string>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(gzipTextChunks(chunks)).arrayBuffer());
}

export interface BookVersion {
  /** Opaque id for this version; pass back to `getVersion`/`restore`. */
  readonly id: string;
  /** The `now` timestamp given to `save`/`replace` when this version was written. */
  readonly timestamp: string;
}

/**
 * The live, per-book GnuCash XML document for one tenant's Book Durable
 * Object. The cloud copy (R2) is always an encrypted, versioned object --
 * never plaintext at rest. Opening a small/rich book downloads and decrypts
 * its latest version into the Durable Object's own (in-memory) working copy;
 * a large plain ledger instead has its rows in the DO's built-in SQLite
 * (`gcw_lb_*` tables) and `BookXmlStore` hands back a lightweight
 * `SqliteBookDocument` facade over them. Saving re-encrypts and writes a
 * *new* R2 version rather than overwriting, so earlier versions stay
 * available as backups, pruned to the most recent `MAX_VERSIONS`. In-memory
 * documents are cached for the life of the DO instance and reloaded from R2
 * (never recreated) after an eviction; SQLite facades are cheap to
 * recreate from the DO's persisted tables. `clear`/`clearAll` drop the
 * in-memory cache early (logout, idle-eviction alarm) instead of relying only
 * on the platform's own, incidental DO eviction, while the DO-SQLite rows
 * remain the book's persisted working copy until replaced/deleted.
 */
export class BookXmlStore {
  private readonly cache = new Map<string, GncXmlDocument>();

  constructor(
    private readonly bucket: R2BucketLike,
    private readonly tenantId: string,
    private readonly masterKey: string,
    private readonly backup?: BookBackupMirror,
    private readonly sqliteBooks?: SqliteBookStore,
  ) {}

  async get(bookId: string): Promise<GncXmlDocument | null> {
    const cached = this.cache.get(bookId);
    if (cached) return cached;
    if (this.sqliteBooks?.has(bookId)) {
      const sqliteDocument = this.sqliteBooks.get(bookId);
      if (sqliteDocument) {
        this.cache.set(bookId, sqliteDocument);
        return sqliteDocument;
      }
    }
    const latest = await this.latestVersionKey(bookId);
    if (!latest) return null;
    const document = await this.loadKey(latest);
    if (document) this.cache.set(bookId, document);
    return document;
  }

  /** Every backup version of this book, newest first. */
  async versions(bookId: string): Promise<BookVersion[]> {
    const prefix = versionPrefix(this.tenantId, bookId);
    const keys = await this.allVersionKeys(bookId);
    const found: BookVersion[] = [];
    for (const key of keys) {
      const id = key.slice(prefix.length);
      const timestamp = versionTimestamp(id);
      if (timestamp) found.push({ id, timestamp });
    }
    return found.reverse();
  }

  /** Reads one specific past version without disturbing the cached current one. */
  async getVersion(bookId: string, versionId: string): Promise<GncXmlDocument | null> {
    // `versionId` arrives from a route param; only ever load one of this
    // book's own top-level version objects, never another store's object
    // under the same prefix.
    if (versionTimestamp(versionId) === null) return null;
    return this.loadKey(`${versionPrefix(this.tenantId, bookId)}${versionId}`);
  }

  /**
   * Makes an old version current again by saving a fresh copy of it --
   * non-destructive: the restore itself becomes a new version, so the
   * version being restored *from* is never lost either.
   */
  async restore(
    bookId: string,
    versionId: string,
    now: string,
  ): Promise<GncXmlDocument | null> {
    if (versionTimestamp(versionId) === null) return null;
    const key = `${versionPrefix(this.tenantId, bookId)}${versionId}`;
    const object = await this.bucket.get(key);
    if (!object) return null;
    const encrypted = new Uint8Array(await object.arrayBuffer());
    const gzipped = await decryptBookBytes(this.masterKey, this.tenantId, encrypted);
    if (this.sqliteBooks && bookXmlByteLength(gzipped) >= SQLITE_BOOK_THRESHOLD_BYTES) {
      let imported: SqliteBookDocument | null = null;
      try {
        imported = await this.sqliteBooks.importXml(bookId, readBookXmlChunks(gzipped));
      } catch {
        // Rich book (slots/business/scheduled/budgets/prices): restore it
        // through the in-memory compact document instead. Staging rows
        // were cleaned up, so the live book is still untouched.
      }
      if (imported) {
        await this.saveGzippedBook(bookId, gzipped, imported, now);
        return imported;
      }
    }
    const document = await readBookDocument(gzipped);
    await this.save(bookId, document, now);
    return document;
  }

  private async loadKey(key: string): Promise<GncXmlDocument | null> {
    const object = await this.bucket.get(key);
    if (!object) return null;
    const encrypted = new Uint8Array(await object.arrayBuffer());
    const gzipped = await decryptBookBytes(this.masterKey, this.tenantId, encrypted);
    return readBookDocument(gzipped);
  }

  /** Replaces the whole book (a new company, or an import) with a fresh document. */
  async replace(
    bookId: string,
    snapshot: BookSnapshot,
    now: string,
  ): Promise<GncXmlDocument> {
    const document = GncXmlDocument.parse(writeGnuCashXml(snapshot));
    await this.save(bookId, document, now);
    return document;
  }

  /** Persists a new version (never overwrites) and prunes beyond `MAX_VERSIONS`. */
  async save(bookId: string, document: GncXmlDocument, now: string): Promise<void> {
    const gzipped = await gzipChunks(document.serializeChunks());
    await this.saveGzippedBook(bookId, gzipped, document, now);
  }

  /**
   * Persists a fresh import from its already-gzipped uploaded XML bytes,
   * skipping a full XML re-serialization/recompression on import. Used only
   * when the upload was already a valid gzip XML book.
   */
  async saveImportedGzippedXml(
    bookId: string,
    gzippedXml: Uint8Array,
    document: GncXmlDocument,
    now: string,
  ): Promise<void> {
    await this.saveGzippedBook(bookId, gzippedXml, document, now);
  }

  private async saveGzippedBook(
    bookId: string,
    gzipped: Uint8Array,
    document: GncXmlDocument,
    now: string,
  ): Promise<void> {
    const encrypted = await encryptBookBytes(this.masterKey, this.tenantId, gzipped);
    await this.bucket.put(versionKey(this.tenantId, bookId, now), encrypted, {
      httpMetadata: { contentType: "application/octet-stream" },
    });
    this.cache.set(bookId, document);
    if (!(document instanceof SqliteBookDocument)) {
      // Replacing a large-book SQLite copy with an ordinary in-memory
      // document (import, restore, or a cloned rich-feature edit) must not
      // leave the old `gcw_lb_*` rows shadowing the R2 version on next get.
      this.sqliteBooks?.remove(bookId);
    }
    await this.pruneOldVersions(bookId);
    if (this.backup) {
      try {
        await this.backup.saveBook(this.tenantId, bookId, encrypted, now);
      } catch (error) {
        // The primary save already succeeded; the daily scheduled job retries
        // the regular backup, so a backup outage must not fail the user's save.
        console.error(
          "book_backup_mirror_failed",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async delete(bookId: string): Promise<void> {
    this.clear(bookId);
    this.sqliteBooks?.remove(bookId);
    const keys = await this.allVersionKeys(bookId);
    for (const key of keys) await this.bucket.delete(key);
  }

  /**
   * Evicts one book's cached decrypted document from memory, without
   * touching its R2 versions -- the next `get` re-downloads and
   * re-decrypts. Used to bound how long decrypted data stays reachable in
   * the Durable Object's memory (logout, idle-eviction alarm), as distinct
   * from `delete`, which also destroys the book itself.
   */
  clear(bookId: string): void {
    this.cache.delete(bookId);
  }

  /** `clear` for every book this store has cached, e.g. on logout or idle eviction. */
  clearAll(): void {
    this.cache.clear();
  }

  /**
   * Every real version object under this book's prefix, sorted oldest
   * first. The same prefix (`tenants/<tenantId>/books/<bookId>/`) also
   * holds non-version objects -- `ReceiptStore` saves receipt images under
   * `.../receipts/<uuid>.<ext>` -- so this filters to keys matching the
   * `<timestamp>_<uuid>.gnucash.gz.enc` version pattern via
   * `versionTimestamp` rather than trusting every listed key to be a
   * version. Without this filter, a receipt key (which always sorts
   * lexically after any ISO-8601 version timestamp) could be mistaken for
   * "the latest version" by `latestVersionKey`, or `pruneOldVersions`
   * could miscount which objects are actually prunable versions.
   */
  private async allVersionKeys(bookId: string): Promise<string[]> {
    const prefix = versionPrefix(this.tenantId, bookId);
    const listing = await this.bucket.list({ prefix });
    return listing.objects
      .map((object) => object.key)
      .filter((key) => versionTimestamp(key.slice(prefix.length)) !== null)
      .sort();
  }

  private async latestVersionKey(bookId: string): Promise<string | null> {
    const keys = await this.allVersionKeys(bookId);
    return keys.length > 0 ? (keys[keys.length - 1] ?? null) : null;
  }

  private async pruneOldVersions(bookId: string): Promise<void> {
    const keys = await this.allVersionKeys(bookId);
    const stale = keys.slice(0, Math.max(0, keys.length - MAX_VERSIONS));
    for (const key of stale) await this.bucket.delete(key);
  }
}
