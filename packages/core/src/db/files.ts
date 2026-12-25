import type { Language } from "../contracts.ts";
import type { Database } from "./sqlite.ts";

/** What the file system said about a file, and when its content was read. */
export interface FileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  readAtMs: number;
}

export interface FileVersion extends FileStamp {
  path: string;
  language: Language;
  contentHash: string;
  lineCount: number;
  indexerVersion: string;
}

/** The columns a scan needs to decide whether a file changed. */
export interface KnownFile extends FileStamp {
  id: number;
  contentHash: string;
  indexerVersion: string;
}

export type FileStore = ReturnType<typeof createFileStore>;

export function createFileStore(db: Database) {
  const selectAll = db.prepare(
    `SELECT id, path, size, mtime_ms, ctime_ms, read_at_ms, content_hash, indexer_version FROM files`,
  );
  const countAll = db.prepare("SELECT count(*) AS count FROM files");
  // Updating in place keeps the id, so rows that point at an edited file stay valid.
  const upsert = db.prepare(
    `INSERT INTO files (path, language, size, mtime_ms, ctime_ms, read_at_ms, content_hash,
                        line_count, indexer_version, parse_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT (path) DO UPDATE SET
       language = excluded.language, size = excluded.size, mtime_ms = excluded.mtime_ms,
       ctime_ms = excluded.ctime_ms, read_at_ms = excluded.read_at_ms,
       content_hash = excluded.content_hash, line_count = excluded.line_count,
       indexer_version = excluded.indexer_version, parse_error = NULL
     RETURNING id`,
  );
  const updateStamp = db.prepare(
    "UPDATE files SET size = ?, mtime_ms = ?, ctime_ms = ?, read_at_ms = ? WHERE id = ?",
  );
  const updateParseError = db.prepare("UPDATE files SET parse_error = ? WHERE id = ?");
  const deleteById = db.prepare("DELETE FROM files WHERE id = ?");

  return {
    /** Every indexed file, by path. */
    known(): Map<string, KnownFile> {
      const files = new Map<string, KnownFile>();
      for (const row of selectAll.iterate()) {
        files.set(String(row["path"]), {
          id: Number(row["id"]),
          size: Number(row["size"]),
          mtimeMs: Number(row["mtime_ms"]),
          ctimeMs: Number(row["ctime_ms"]),
          readAtMs: Number(row["read_at_ms"]),
          contentHash: String(row["content_hash"]),
          indexerVersion: String(row["indexer_version"]),
        });
      }
      return files;
    },
    count(): number {
      return Number(countAll.get()?.["count"]);
    },
    /** Inserts or updates the row, clears its parse error and returns its id. */
    save(file: FileVersion): number {
      const row = upsert.get(
        file.path,
        file.language,
        file.size,
        file.mtimeMs,
        file.ctimeMs,
        file.readAtMs,
        file.contentHash,
        file.lineCount,
        file.indexerVersion,
      );
      return Number(row?.["id"]);
    },
    updateStamp(id: number, stamp: FileStamp): void {
      updateStamp.run(stamp.size, stamp.mtimeMs, stamp.ctimeMs, stamp.readAtMs, id);
    },
    setParseError(id: number, message: string): void {
      updateParseError.run(message, id);
    },
    remove(id: number): void {
      deleteById.run(id);
    },
  };
}
