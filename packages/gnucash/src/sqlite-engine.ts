// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A read-only SQLite database opened from raw file bytes, entirely in
 * memory, through `sql.js` (MIT; SQLite itself is public domain) compiled to
 * WebAssembly -- so a GnuCash SQLite book can be read inside a Worker with
 * no container, native addon, subprocess or filesystem.
 *
 * Why `sql.js` and not the alternatives (all checked for real in workerd by
 * `sqlite-engine.runtime.test.ts`, not assumed):
 *  - `@sqlite.org/sqlite-wasm` (Apache-2.0) fails to initialise in workerd:
 *    its bootstrap builds small WASM trampolines at runtime
 *    (`jsFuncToWasm` -> `new WebAssembly.Module(bytes)`), which workerd
 *    refuses ("Wasm code generation disallowed by embedder").
 *  - `wa-sqlite` publishes no license field to npm (an unknown license
 *    fails `pnpm check:licenses`).
 *  - `@libsql/client` reads files through a native addon or a remote
 *    server, never raw bytes in memory.
 *
 * Two workerd-specific details, both handled here so callers do not need to:
 *  - workerd forbids compiling WASM from bytes at runtime, so the caller
 *    passes an already-compiled `WebAssembly.Module` (a Worker gets one by
 *    importing `sql.js/dist/sql-wasm.wasm`, which wrangler bundles as a
 *    compiled module) and `instantiateWasm` instantiates it directly.
 *  - `sql.js`'s Emscripten loader reads `self.location.href` when it sees a
 *    `WorkerGlobalScope`, which workerd defines without a `location`. It
 *    reads it only to locate the `.wasm` file -- never used here because
 *    `instantiateWasm` supplies the module -- so a placeholder `location`
 *    is set for the synchronous start of initialisation and removed again
 *    straight away.
 *
 * INTEGER columns come back as `bigint` (`useBigInt`), never a JavaScript
 * `number`, so a 64-bit GnuCash amount numerator is read exactly.
 */

import initSqlJs from "sql.js";

import { BookFormatError } from "./book-file.ts";

/** One SQLite cell: INTEGER as `bigint`, REAL as `number`, TEXT, BLOB or NULL. */
export type SqliteValue = bigint | number | string | Uint8Array | null;

export type SqliteRow = Readonly<Record<string, SqliteValue>>;

export interface SqliteDatabase {
  /** Every row of a read query, keyed by column name. */
  all(sql: string): SqliteRow[];
  close(): void;
}

/** A writable in-memory SQLite database, used by the XML -> SQLite exporter. */
export interface SqliteWriter {
  run(sql: string, params?: readonly SqliteValue[]): void;
  export(): Uint8Array;
  close(): void;
}

interface SqlJsStatement {
  step(): boolean;
  getColumnNames(): string[];
  get(params: null, config: { useBigInt: boolean }): SqliteValue[];
  free(): void;
}

interface SqlJsDatabase {
  prepare(sql: string): SqlJsStatement;
  run(sql: string, params?: Array<string | number | Uint8Array | null>): unknown;
  export(): Uint8Array;
  close(): void;
}

interface SqlJsStatic {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

type InitSqlJs = (config: {
  instantiateWasm(
    imports: WebAssembly.Imports,
    done: (instance: WebAssembly.Instance) => void,
  ): WebAssembly.Exports;
}) => Promise<SqlJsStatic>;

let engine: Promise<SqlJsStatic> | undefined;

/**
 * Starts sql.js once per isolate. sql.js itself caches its first start
 * forever and, if instantiating the module throws, never settles that
 * promise -- so the failure is caught here and rejected instead of hanging
 * every later import. (Only a wrong `.wasm` module can cause it; there is
 * no retry, because sql.js would hand back the same stuck start.)
 */
function loadEngine(wasm: WebAssembly.Module): Promise<SqlJsStatic> {
  if (engine) return engine;
  const scope = globalThis as { location?: unknown };
  const placeholder = scope.location === undefined;
  if (placeholder) scope.location = { href: "https://sql.js.invalid/" };
  try {
    engine = new Promise<SqlJsStatic>((resolve, reject) => {
      (initSqlJs as unknown as InitSqlJs)({
        instantiateWasm(imports, done) {
          try {
            const instance = new WebAssembly.Instance(wasm, imports);
            done(instance);
            return instance.exports;
          } catch (error) {
            reject(error);
            return {};
          }
        },
      }).then(resolve, reject);
    });
  } finally {
    if (placeholder) delete scope.location;
  }
  return engine;
}

const SQLITE_HEADER = "SQLite format 3\u0000";

/**
 * Opens `bytes` as a SQLite database. Throws {@linkcode BookFormatError} for
 * anything that is not a readable SQLite file: a missing magic header, or a
 * file SQLite itself rejects (corrupt header, truncated, wrong page size).
 */
export async function openSqliteDatabase(
  bytes: Uint8Array,
  wasm: WebAssembly.Module,
): Promise<SqliteDatabase> {
  if (new TextDecoder().decode(bytes.subarray(0, 16)) !== SQLITE_HEADER) {
    throw new BookFormatError("not a SQLite database");
  }
  const SQL = await loadEngine(wasm);
  // Copies the bytes into sql.js's in-memory filesystem; SQLite opens the
  // file lazily, so nothing is validated until the first query below.
  const raw = new SQL.Database(bytes);
  const database: SqliteDatabase = {
    all(sql) {
      let statement: SqlJsStatement | undefined;
      try {
        statement = raw.prepare(sql);
        const columns = statement.getColumnNames();
        const rows: SqliteRow[] = [];
        while (statement.step()) {
          const values = statement.get(null, { useBigInt: true });
          const row: Record<string, SqliteValue> = {};
          columns.forEach((column, index) => {
            row[column] = values[index] ?? null;
          });
          rows.push(row);
        }
        return rows;
      } catch (error) {
        throw new BookFormatError(`SQLite query failed: ${String(error)}`);
      } finally {
        statement?.free();
      }
    },
    close() {
      raw.close();
    },
  };
  // sql.js opens lazily; reading the schema makes SQLite validate the file
  // header and first page now, so a corrupt upload fails here.
  try {
    database.all("SELECT name FROM sqlite_master");
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

/**
 * Creates an empty in-memory SQLite database that can be written to and
 * exported as bytes, using the same pre-compiled WASM module contract as
 * {@linkcode openSqliteDatabase}. Bigints are bound as decimal strings so
 * SQLite's INTEGER affinity stores every 64-bit numerator/denominator
 * exactly instead of losing precision through a JavaScript number.
 */
export async function createSqliteWriter(
  wasm: WebAssembly.Module,
): Promise<SqliteWriter> {
  const SQL = await loadEngine(wasm);
  const raw = new SQL.Database();
  return {
    run(sql, params = []) {
      const bound = params.map((value) =>
        typeof value === "bigint" ? value.toString() : value,
      );
      raw.run(sql, bound);
    },
    export() {
      return raw.export();
    },
    close() {
      raw.close();
    },
  };
}
