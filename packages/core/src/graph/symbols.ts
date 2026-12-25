import { CodeSymbolSchema, type CodeSymbol } from "../contracts.ts";
import { assertLimit } from "../db/limits.ts";
import type { Database } from "../db/sqlite.ts";

/** Greater than any character, so that `[query, query + LAST_CHARACTER)` holds every prefix match. */
const LAST_CHARACTER = "\u{10FFFF}";

export const MAX_SYMBOL_LIMIT = 500;

export interface FindSymbolsOptions {
  /** From 1 to 500. Default: 50. */
  limit?: number;
}

/**
 * Symbols whose name is or starts with `query`, ignoring ASCII case. Exact matches come first, then
 * names that differ in case only, then prefixes.
 */
export function findSymbols(
  db: Database,
  query: string,
  { limit = 50 }: FindSymbolsOptions = {},
): CodeSymbol[] {
  assertLimit(limit, MAX_SYMBOL_LIMIT);
  if (query === "") return [];
  return db
    .prepare(
      `SELECT symbols.*, path
       FROM symbols JOIN files ON files.id = file_id
       WHERE name >= :query COLLATE NOCASE AND name < :end COLLATE NOCASE
       ORDER BY name = :query DESC, name = :query COLLATE NOCASE DESC,
                name COLLATE NOCASE, name, path, start_line, start_col
       LIMIT :limit`,
    )
    .all({ query, end: query + LAST_CHARACTER, limit })
    .map(toCodeSymbol);
}

/** Expects a row of `symbols` joined with the path of its file. */
export function toCodeSymbol(row: Record<string, unknown>): CodeSymbol {
  return CodeSymbolSchema.parse({
    path: row["path"],
    name: row["name"],
    kind: row["kind"],
    exported: row["exported"] === 1,
    parentName: row["parent_name"],
    signature: row["signature"],
    doc: row["doc"],
    startLine: row["start_line"],
    endLine: row["end_line"],
    startCol: row["start_col"],
    endCol: row["end_col"],
  });
}
