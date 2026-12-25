import { IndexStatusSchema, type IndexStatus, type VectorStatus } from "../contracts.ts";
import { countPendingChunks } from "./chunks.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import type { Database } from "./sqlite.ts";
import { readBrokenConfigs } from "./state.ts";
import { readEmbeddingSpace } from "./vector.ts";

/** What an index holds, and what is missing or broken in it. */
export function getIndexStatus(db: Database, vectors: VectorStatus): IndexStatus {
  const count = (table: string): number =>
    Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.["n"]);
  return IndexStatusSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    vectors,
    embeddingSpace: readEmbeddingSpace(db) ?? null,
    files: count("files"),
    symbols: count("symbols"),
    imports: count("imports"),
    exports: count("exports"),
    chunks: count("chunks"),
    pendingChunks: countPendingChunks(db),
    parseErrors: db
      .prepare(
        "SELECT path, parse_error AS message FROM files WHERE parse_error IS NOT NULL ORDER BY path",
      )
      .all(),
    brokenConfigs: readBrokenConfigs(db),
  });
}
