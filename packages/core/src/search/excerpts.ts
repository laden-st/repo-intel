import { CodeExcerptSchema, RepoPathSchema, type CodeExcerpt } from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import { isDeniedPath } from "../fs/policy.ts";

type Place = Pick<CodeExcerpt, "path" | "startLine" | "endLine">;

const COLUMNS = "chunks.id, path, start_line, end_line, text";

/**
 * The whole code at the places that a search found, in the same order; a hit has only a snippet. It
 * comes from the index, not from the disk.
 */
export function getExcerpts(db: Database, places: readonly Place[]): CodeExcerpt[] {
  const select = db.prepare(
    `SELECT ${COLUMNS} FROM chunks JOIN files ON files.id = file_id
     WHERE path = ? AND start_line = ? AND end_line = ?
     ORDER BY chunks.id`,
  );
  // A very long line is cut into several chunks at the same place.
  const chunks = new Map<unknown, Record<string, unknown>>();
  for (const { path, startLine, endLine } of places) {
    for (const row of select.all(path, startLine, endLine)) chunks.set(row["id"], row);
  }
  return [...chunks.values()].flatMap(toExcerpt);
}

/** The code of a file from its beginning, in at most `limit` pieces, which may overlap. */
export function getFileExcerpts(db: Database, path: string, limit: number): CodeExcerpt[] {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM chunks JOIN files ON files.id = file_id
       WHERE path = ? ORDER BY start_line, chunks.id LIMIT ?`,
    )
    .all(path, limit)
    .flatMap(toExcerpt);
}

/** Leaves out what a scan would never store: the index can come with a repository. */
function toExcerpt(row: Record<string, unknown>): CodeExcerpt[] {
  const path = RepoPathSchema.safeParse(row["path"]);
  if (!path.success || isDeniedPath(path.data)) return [];
  return [
    CodeExcerptSchema.parse({
      path: path.data,
      startLine: row["start_line"],
      endLine: row["end_line"],
      text: row["text"],
    }),
  ];
}
