import { getLoadablePath } from "sqlite-vec";

import type { VectorStatus } from "../contracts.ts";
import type { Database } from "./sqlite.ts";

/** Loads `sqlite-vec`. A failure is reported in the result: only vector search depends on it. */
export function loadVectorExtension(db: Database, extensionPath?: string): VectorStatus {
  try {
    db.loadExtension(extensionPath ?? getLoadablePath());
    const version = String(db.prepare("SELECT vec_version() AS version").get()?.["version"]);
    return { vectorMode: "available", version };
  } catch (error) {
    return { vectorMode: "unavailable", reason: `sqlite-vec failed to load: ${String(error)}` };
  }
}

/** `vec0` only accepts integer row ids, and node:sqlite binds a JS number as a float. */
export function toVectorRowId(id: number): bigint {
  return BigInt(id);
}

/** Respects the view's offset: a slice of a batched embedding tensor shares one large buffer. */
export function toVectorBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}
