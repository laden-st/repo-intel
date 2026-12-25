import { dirname, sep } from "node:path";

import { getLoadablePath } from "sqlite-vec";

import type { VectorStatus } from "../contracts.ts";
import type { Database } from "./sqlite.ts";
import { readState, writeState } from "./state.ts";

/** The limit of `sqlite-vec` for a k-nearest-neighbors query. */
export const MAX_NEIGHBORS = 4096;
const MAX_DIMENSIONS = 8192;

/** What produced a set of vectors. Vectors of different spaces cannot be compared. */
export interface EmbeddingSpace {
  model: string;
  dimensions: number;
  dtype: string;
}

/** Loads `sqlite-vec`. A failure is reported in the result: only vector search depends on it. */
export function loadVectorExtension(db: Database, extensionPath?: string): VectorStatus {
  let path = extensionPath;
  try {
    path ??= getLoadablePath();
    db.loadExtension(path);
    const version = String(db.prepare("SELECT vec_version() AS version").get()?.["version"]);
    return { vectorMode: "available", version };
  } catch (error) {
    // The reason is shown to clients, which must not learn where this program is installed.
    const directory = path === undefined ? "" : `${dirname(path)}${sep}`;
    const reason = directory ? String(error).replaceAll(directory, "") : String(error);
    return { vectorMode: "unavailable", reason: `sqlite-vec failed to load: ${reason}` };
  }
}

/**
 * Makes this connection keep `chunks_vec` in step with `chunks`, if the table exists. Needs
 * `sqlite-vec`.
 *
 * `vec0` has no foreign keys, so a trigger deletes the vector of a deleted chunk, also when the chunk
 * goes with its file. The trigger is temporary because a stored one would make every deletion fail
 * where `sqlite-vec` is not loaded. What such a connection left behind is cleaned up here.
 */
export function attachVectorTable(db: Database): void {
  if (!hasVectorTable(db)) return;
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS chunks_vec_delete AFTER DELETE ON main.chunks BEGIN
      DELETE FROM chunks_vec WHERE rowid = old.id;
    END;
  `);
  const orphans = "SELECT rowid FROM chunks_vec WHERE rowid NOT IN (SELECT id FROM chunks)";
  // Looked up first, because even a DELETE without a match waits for other writers. As one statement
  // it is atomic, inside a transaction or not.
  if (db.prepare(`${orphans} LIMIT 1`).get()) {
    db.exec(`DELETE FROM chunks_vec WHERE rowid IN (${orphans})`);
  }
}

export function hasVectorTable(db: Database): boolean {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'chunks_vec'").get() !== undefined;
}

/** The space of the stored vectors; undefined before the first one. */
export function readEmbeddingSpace(db: Database): EmbeddingSpace | undefined {
  const model = readState(db, "embed_model");
  const dimensions = Number(readState(db, "embed_dim"));
  const dtype = readState(db, "embed_dtype");
  if (model === undefined || dtype === undefined || !hasVectorTable(db)) return undefined;
  return { model, dimensions, dtype };
}

export function isSameSpace(a: EmbeddingSpace | undefined, b: EmbeddingSpace): boolean {
  return a?.model === b.model && a.dimensions === b.dimensions && a.dtype === b.dtype;
}

/**
 * Drops every vector and starts an empty table for another space; all chunks become pending. Call it
 * in a transaction.
 */
export function resetVectorTable(db: Database, { model, dimensions, dtype }: EmbeddingSpace): void {
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) {
    throw new RangeError(`dimensions must be from 1 to ${MAX_DIMENSIONS}, got ${dimensions}`);
  }
  db.exec(`
    DROP TABLE IF EXISTS chunks_vec;
    CREATE VIRTUAL TABLE chunks_vec USING vec0(
      embedding float[${dimensions}] distance_metric=cosine
    );
    UPDATE chunks SET embed_status = 'pending', embed_model = NULL;
  `);
  writeState(db, "embed_model", model);
  writeState(db, "embed_dim", String(dimensions));
  writeState(db, "embed_dtype", dtype);
  attachVectorTable(db);
}

/**
 * Whether a vector has a direction. `vec0` accepts NaN and zero vectors, but their cosine distance is
 * null, which sorts before every real match.
 */
export function isUsableVector(vector: Float32Array): boolean {
  let squares = 0;
  for (const value of vector) squares += value * value;
  return Number.isFinite(squares) && squares > 0;
}

/** `vec0` only accepts integer row ids, and node:sqlite binds a JS number as a float. */
export function toVectorRowId(id: number): bigint {
  return BigInt(id);
}

/** Respects the view's offset: a slice of a batched embedding tensor shares one large buffer. */
export function toVectorBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}
