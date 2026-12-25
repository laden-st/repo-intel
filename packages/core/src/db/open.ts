import type { VectorStatus } from "../contracts.ts";
import { assertCurrentSchema, migrate } from "./migrations.ts";
import { Database } from "./sqlite.ts";
import { attachVectorTable, loadVectorExtension } from "./vector.ts";

export interface OpenDatabaseOptions {
  /** `false` disables vector search; a string overrides the path of the bundled `sqlite-vec`. */
  vectorExtension?: string | false;
  /** Fails if there is no index or if its schema is not current, and never changes it. */
  readOnly?: boolean;
}

export interface OpenedDatabase {
  db: Database;
  vectors: VectorStatus;
}

/** Opens (creating if needed) an index database and brings its schema up to date. */
export function openDatabase(
  location: string,
  { vectorExtension, readOnly = false }: OpenDatabaseOptions = {},
): OpenedDatabase {
  const allowExtension = vectorExtension !== false;
  const db = new Database(location, { allowExtension, readOnly, timeout: 5000 });
  try {
    db.exec("PRAGMA temp_store = MEMORY");
    if (readOnly) {
      // The index can come with a repository that is not trusted: nothing in its schema may then use
      // functions or tables with side effects. A writer cannot do that, its trigger needs `vec0`.
      db.exec("PRAGMA trusted_schema = OFF");
    } else {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
      `);
    }
    let vectors: VectorStatus = { vectorMode: "unavailable", reason: "Disabled by the caller" };
    if (vectorExtension !== false) {
      vectors = loadVectorExtension(db, vectorExtension);
      db.enableLoadExtension(false);
    }
    if (readOnly) {
      assertCurrentSchema(db);
    } else {
      migrate(db);
      if (vectors.vectorMode === "available") attachVectorTable(db);
    }
    return { db, vectors };
  } catch (error) {
    db.close();
    throw error;
  }
}
