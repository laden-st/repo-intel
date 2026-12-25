import type { VectorStatus } from "../contracts.ts";
import { migrate } from "./migrations.ts";
import { Database } from "./sqlite.ts";
import { attachVectorTable, loadVectorExtension } from "./vector.ts";

export interface OpenDatabaseOptions {
  /** `false` disables vector search; a string overrides the path of the bundled `sqlite-vec`. */
  vectorExtension?: string | false;
}

export interface OpenedDatabase {
  db: Database;
  vectors: VectorStatus;
}

/** Opens (creating if needed) an index database and brings its schema up to date. */
export function openDatabase(
  location: string,
  { vectorExtension }: OpenDatabaseOptions = {},
): OpenedDatabase {
  const db = new Database(location, { allowExtension: vectorExtension !== false, timeout: 5000 });
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
    `);
    let vectors: VectorStatus = { vectorMode: "unavailable", reason: "Disabled by the caller" };
    if (vectorExtension !== false) {
      vectors = loadVectorExtension(db, vectorExtension);
      db.enableLoadExtension(false);
    }
    migrate(db);
    if (vectors.vectorMode === "available") attachVectorTable(db);
    return { db, vectors };
  } catch (error) {
    db.close();
    throw error;
  }
}
