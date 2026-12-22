// SPDX-License-Identifier: AGPL-3.0-only

/** Data-access helpers for saved statement import maps (raw DELETE stays here). */
export interface ImportMapSql {
  exec(query: string, ...bindings: Array<string | number | null>): unknown;
}

export function updateImportMap(
  sql: ImportMapSql,
  id: string,
  bookId: string,
  name: string,
  mappingJson: string,
): void {
  sql.exec(
    "UPDATE gcw_import_maps SET name = ?, mapping_json = ? WHERE id = ? AND book_id = ?",
    name,
    mappingJson,
    id,
    bookId,
  );
}

export function deleteImportMap(sql: ImportMapSql, id: string, bookId: string): void {
  sql.exec("DELETE FROM gcw_import_maps WHERE id = ? AND book_id = ?", id, bookId);
}
