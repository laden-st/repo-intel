import type { Database } from "./sqlite.ts";
import { withTransaction } from "./transaction.ts";

/** Applied in order; `PRAGMA user_version` stores how many ran. Never edit a released entry. */
const MIGRATIONS = [
  `CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    language TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    ctime_ms REAL NOT NULL,
    read_at_ms INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    line_count INTEGER NOT NULL,
    indexer_version TEXT NOT NULL,
    parse_error TEXT
  ) STRICT;`,

  `CREATE TABLE symbols (
    id INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    exported INTEGER NOT NULL,
    parent_name TEXT,
    signature TEXT NOT NULL,
    doc TEXT,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    start_col INTEGER NOT NULL,
    end_col INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX symbols_file_id ON symbols (file_id);
  CREATE INDEX symbols_name ON symbols (name COLLATE NOCASE);

  CREATE TABLE imports (
    id INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files (id) ON DELETE CASCADE,
    specifier TEXT NOT NULL,
    kind TEXT NOT NULL,
    is_type_only INTEGER NOT NULL,
    -- The specifier is an expression, stored as source text: nothing to resolve.
    is_computed INTEGER NOT NULL,
    -- Not a foreign key: it may be a file that is not indexed, such as JSON.
    resolved_path TEXT,
    resolution TEXT NOT NULL,
    imported_names TEXT NOT NULL,
    line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    CHECK ((resolution = 'resolved') = (resolved_path IS NOT NULL))
  ) STRICT;
  CREATE INDEX imports_file_id ON imports (file_id);
  CREATE INDEX imports_resolved_path ON imports (resolved_path) WHERE resolved_path IS NOT NULL;

  CREATE TABLE exports (
    id INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files (id) ON DELETE CASCADE,
    -- '*' for \`export * from\`.
    export_name TEXT NOT NULL,
    -- Name in this file, or in the source module when there is one; '*' for its namespace.
    local_name TEXT,
    source_specifier TEXT,
    is_type_only INTEGER NOT NULL,
    is_star INTEGER NOT NULL,
    line INTEGER NOT NULL,
    end_line INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX exports_file_id ON exports (file_id, export_name);
  CREATE INDEX exports_export_name ON exports (export_name);

  -- State of the index as a whole, owned by the indexer.
  CREATE TABLE index_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;`,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function migrate(db: Database): void {
  if (readSchemaVersion(db) === SCHEMA_VERSION) return;

  withTransaction(db, () => {
    // Read again under the write lock: another process may have migrated in between.
    const current = readSchemaVersion(db);
    if (!Number.isInteger(current) || current < 0) {
      throw new Error(`Index schema version ${current} is not valid`);
    }
    if (current > SCHEMA_VERSION) {
      throw new Error(
        `Index schema version ${current} is newer than the supported version ${SCHEMA_VERSION}`,
      );
    }
    for (const sql of MIGRATIONS.slice(current)) db.exec(sql);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

function readSchemaVersion(db: Database): number {
  return Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);
}
