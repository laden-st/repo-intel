import * as z from "zod";

import { RepoPathSchema } from "../contracts.ts";
import type { Database } from "./sqlite.ts";

/** Facts about the index as a whole, kept in `index_state`. */
export type StateKey =
  /** `INDEXER_VERSION:` and the tree that all stored import targets were resolved against. */
  | "tree_state"
  | "broken_configs"
  /** What produced the vectors in `chunks_vec`. */
  | "embed_model"
  | "embed_dim"
  | "embed_dtype";

export function readState(db: Database, key: StateKey): string | undefined {
  const row = db.prepare("SELECT value FROM index_state WHERE key = ?").get(key);
  return row && String(row["value"]);
}

/** Every file with settings that could not be used when imports were resolved last, see `ImportResolver`. */
export function readBrokenConfigs(db: Database): string[] {
  return z.array(RepoPathSchema).parse(JSON.parse(readState(db, "broken_configs") ?? "[]"));
}

export function writeState(db: Database, key: StateKey, value: string): void {
  db.prepare(
    `INSERT INTO index_state (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function clearState(db: Database, key: StateKey): void {
  db.prepare("DELETE FROM index_state WHERE key = ?").run(key);
}
