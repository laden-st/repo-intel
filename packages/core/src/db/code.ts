import type { ParsedFile } from "../ast/parse.ts";
import type { ResolvedImport } from "../ast/resolve.ts";
import type { ParsedImport } from "../ast/modules.ts";
import type { ImportKind } from "../contracts.ts";
import type { Database } from "./sqlite.ts";

export interface StoredImport {
  id: number;
  fileId: number;
  importer: string;
  specifier: string;
  kind: ImportKind;
  resolution: string;
  resolvedPath: string | null;
}

export type CodeStore = ReturnType<typeof createCodeStore>;

/** Writes what is extracted from source files: symbols, imports and exports. */
export function createCodeStore(db: Database) {
  const deletes = ["symbols", "imports", "exports"].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE file_id = ?`),
  );
  const insertSymbol = db.prepare(
    `INSERT INTO symbols (file_id, name, kind, exported, parent_name, signature, doc,
                          start_line, end_line, start_col, end_col)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertImport = db.prepare(
    `INSERT INTO imports (file_id, specifier, kind, is_type_only, is_computed, resolved_path,
                          resolution, imported_names, line, end_line)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertExport = db.prepare(
    `INSERT INTO exports (file_id, export_name, local_name, source_specifier, is_type_only,
                          is_star, line, end_line)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectResolvable = db.prepare(
    `SELECT imports.id, file_id, path, specifier, kind, resolution, resolved_path
     FROM imports JOIN files ON files.id = file_id
     WHERE is_computed = 0`,
  );
  const updateTarget = db.prepare(
    "UPDATE imports SET resolution = ?, resolved_path = ? WHERE id = ?",
  );
  const selectState = db.prepare("SELECT value FROM index_state WHERE key = ?");
  const upsertState = db.prepare(
    `INSERT INTO index_state (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  );
  const deleteState = db.prepare("DELETE FROM index_state WHERE key = ?");

  return {
    /** Replaces everything stored for a file. */
    replace(
      fileId: number,
      { symbols, imports, exports }: ParsedFile,
      locate: (entry: ParsedImport) => ResolvedImport,
    ): void {
      for (const statement of deletes) statement.run(fileId);
      for (const symbol of symbols) {
        insertSymbol.run(
          fileId,
          symbol.name,
          symbol.kind,
          Number(symbol.exported),
          symbol.parentName,
          symbol.signature,
          symbol.doc,
          symbol.startLine,
          symbol.endLine,
          symbol.startCol,
          symbol.endCol,
        );
      }
      for (const entry of imports) {
        const { resolution, path } = locate(entry);
        insertImport.run(
          fileId,
          entry.specifier,
          entry.kind,
          Number(entry.isTypeOnly),
          Number(entry.isComputed),
          path,
          resolution,
          JSON.stringify(entry.importedNames),
          entry.line,
          entry.endLine,
        );
      }
      for (const entry of exports) {
        insertExport.run(
          fileId,
          entry.exportName,
          entry.localName,
          entry.sourceSpecifier,
          Number(entry.isTypeOnly),
          Number(entry.isStar),
          entry.line,
          entry.endLine,
        );
      }
    },
    /** Every import whose specifier is known, in all files. */
    resolvableImports(): StoredImport[] {
      return selectResolvable.all().map((row) => ({
        id: Number(row["id"]),
        fileId: Number(row["file_id"]),
        importer: String(row["path"]),
        specifier: String(row["specifier"]),
        kind: row["kind"] as ImportKind,
        resolution: String(row["resolution"]),
        resolvedPath: row["resolved_path"] === null ? null : String(row["resolved_path"]),
      }));
    },
    updateTarget(importId: number, { resolution, path }: ResolvedImport): void {
      updateTarget.run(resolution, path, importId);
    },
    readState(key: string): string | undefined {
      const row = selectState.get(key);
      return row && String(row["value"]);
    },
    writeState(key: string, value: string): void {
      upsertState.run(key, value);
    },
    clearState(key: string): void {
      deleteState.run(key);
    },
  };
}
