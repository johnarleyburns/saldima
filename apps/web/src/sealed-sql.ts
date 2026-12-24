// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The live database with its money details sealed. Cloudflare encrypts the
 * disk; this adds our own layer inside the rows, so a copy of the database is
 * no use without `MASTER_KEY`.
 *
 * Writes seal what must not be readable: `sql.seal(text)`. Reads need nothing:
 * a sealed value in one of `SEALED_COLUMNS` comes back opened. Rows from before
 * this layer are readable text and pass through, until `sealOldRows` seals them.
 *
 * The database API is synchronous and Web Crypto is not, hence `node:crypto`.
 */
import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { masterKeyBytes } from "./auth.ts";

export type SqlValue = string | number | null;
type Row = Record<string, unknown>;

export interface SqlCursor {
  toArray(): Row[];
  [Symbol.iterator](): Iterator<Row>;
}

export interface RawSql {
  exec(query: string, ...bindings: SqlValue[]): { toArray(): Row[] };
}

export interface SealingSql {
  exec(query: string, ...bindings: SqlValue[]): SqlCursor;
  /** Encrypts `text` for storage. Empty text stays empty. */
  seal(text: string): string;
}

/** No XML book, form or JSON text can start with this control character. */
const PREFIX = "\u0001s1:";
/** Tested first: ordinary text never has it, and it is one comparison. */
const MARK = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The only columns opened on read. A join may add `t_` or `s_` in front. */
export const SEALED_COLUMNS: ReadonlySet<string> = new Set([
  "accounts",
  "amount",
  "beginning_num",
  "code",
  "description",
  "doc_link",
  "ending_num",
  "memo",
  "name",
  "notes",
  "num",
  "payee",
  "payload",
  "quantity_num",
  "response",
  "simplefin_account_name",
  "value_num",
  "void_former_notes",
  "void_former_quantity_num",
  "void_former_value_num",
  "void_reason",
]);

export class SealedSql implements SealingSql {
  private key: KeyObject | null = null;

  constructor(
    /** The database as it is, for work on the stored form itself. */
    readonly raw: RawSql,
    private readonly masterKey: string,
    private readonly tenantId: string,
  ) {}

  exec(query: string, ...bindings: SqlValue[]): SqlCursor {
    const cursor = this.raw.exec(query, ...bindings);
    // Every row has the same columns, so which to open is settled once.
    let sealable: string[] | null = null;
    const open = (row: Row): Row => {
      sealable ??= Object.keys(row).filter((column) =>
        SEALED_COLUMNS.has(column.replace(/^[ts]_/, "")),
      );
      for (const column of sealable) {
        const value = row[column];
        if (typeof value === "string" && isSealed(value)) {
          row[column] = this.open(value);
        }
      }
      return row;
    };
    return {
      toArray: () => cursor.toArray().map(open),
      *[Symbol.iterator]() {
        const rows =
          Symbol.iterator in cursor
            ? (cursor as unknown as Iterable<Row>)
            : cursor.toArray();
        for (const row of rows) yield open(row);
      },
    };
  }

  seal(text: string): string {
    if (text === "") return "";
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.sealingKey(), iv);
    const body = cipher.update(text, "utf8");
    const end = cipher.final();
    return (
      PREFIX + Buffer.concat([iv, body, end, cipher.getAuthTag()]).toString("base64")
    );
  }

  private open(sealed: string): string {
    const bytes = Buffer.from(sealed.slice(PREFIX.length), "base64");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.sealingKey(),
      bytes.subarray(0, IV_BYTES),
    );
    const end = bytes.length - TAG_BYTES;
    decipher.setAuthTag(bytes.subarray(end));
    return (
      decipher.update(bytes.subarray(IV_BYTES, end), undefined, "utf8") +
      decipher.final("utf8")
    );
  }

  private sealingKey(): KeyObject {
    this.key ??= createSecretKey(
      Buffer.from(
        hkdfSync(
          "sha256",
          masterKeyBytes(this.masterKey),
          this.tenantId,
          "saldima/rows/v1",
          32,
        ),
      ),
    );
    return this.key;
  }
}

/** Whether a stored value is already sealed. */
export function isSealed(value: string): boolean {
  return value.charCodeAt(0) === MARK && value.startsWith(PREFIX);
}
