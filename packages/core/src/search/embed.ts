import { EmbedResultSchema, type EmbedResult, type VectorStatus } from "../contracts.ts";
import { countPendingChunks, createEmbeddingStore, type PendingChunk } from "../db/chunks.ts";
import type { Database } from "../db/sqlite.ts";
import { withTransaction } from "../db/transaction.ts";
import { isSameSpace, isUsableVector, readEmbeddingSpace, resetVectorTable } from "../db/vector.ts";
import type { Embedder } from "./embedder.ts";

export const MAX_BATCH_SIZE = 256;

export interface EmbedOptions {
  db: Database;
  /** From `openDatabase()`. */
  vectors: VectorStatus;
  embedder: Embedder;
  /**
   * Chunks per call of the embedder, from 1 to 256. Default: 8. On a CPU a larger batch is not faster,
   * needs more memory and loses more work when it is aborted.
   */
  batchSize?: number;
  signal?: AbortSignal;
  /** Asked after each batch. If something else is more urgent, the rest stays pending. */
  isPaused?: (() => boolean) | undefined;
  /** Called after each batch with the number of chunks done and still to do. */
  onProgress?: (done: number, pending: number) => void;
}

/**
 * Embeds every chunk that has no vector yet. If the stored vectors are from another model, they are
 * dropped and all chunks are embedded again.
 *
 * No transaction is open while the embedder works, so scans and searches can go on. Each batch is
 * written at once; after an error or an abort, the batches before it stay and the rest is pending.
 */
export async function embedPendingChunks({
  db,
  vectors,
  embedder,
  batchSize = 8,
  signal,
  isPaused,
  onProgress,
}: EmbedOptions): Promise<EmbedResult> {
  if (vectors.vectorMode !== "available") {
    throw new Error(`Vectors cannot be stored: ${vectors.reason}`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new RangeError(`batchSize must be from 1 to ${MAX_BATCH_SIZE}, got ${batchSize}`);
  }
  signal?.throwIfAborted();

  const reset = withTransaction(db, () => {
    const current = readEmbeddingSpace(db);
    if (isSameSpace(current, embedder)) return false;
    resetVectorTable(db, embedder);
    return current !== undefined;
  });

  const store = createEmbeddingStore(db);
  const result = { embedded: 0, skipped: 0, discarded: 0 };
  let lastId = 0;
  for (;;) {
    const batch = store.pending(lastId, batchSize);
    lastId = batch.at(-1)?.id ?? lastId;
    if (batch.length === 0) break;

    // oxlint-disable-next-line no-await-in-loop -- One batch at a time: the CPU is the bottleneck.
    const embeddings = await abortable(embedder.embed(batch.map(({ input }) => input)), signal);
    assertComplete(embeddings, batch, embedder);

    withTransaction(db, () => {
      // Another process may have switched to its own model during the await.
      if (!isSameSpace(readEmbeddingSpace(db), embedder)) {
        throw new Error("The index was switched to another embedding model in the meantime");
      }
      for (const [index, chunk] of batch.entries()) {
        const vector = embeddings[index];
        const usable = vector && isUsableVector(vector) ? vector : null;
        // A scan may have replaced the chunk during the await: then the vector is out of date.
        if (!store.settle(chunk, embedder.model, usable)) result.discarded++;
        else if (usable) result.embedded++;
        else result.skipped++;
      }
    });
    onProgress?.(result.embedded + result.skipped, countPendingChunks(db));
    if (isPaused?.()) break;
  }
  return EmbedResultSchema.parse({ ...result, pending: countPendingChunks(db), reset });
}

/** A wrong count or size is a bug of the embedder that would put vectors on the wrong chunks. */
function assertComplete(
  embeddings: readonly Float32Array[],
  batch: readonly PendingChunk[],
  { model, dimensions }: Embedder,
): void {
  const isComplete =
    embeddings.length === batch.length &&
    embeddings.every((embedding) => embedding.length === dimensions);
  if (!isComplete) {
    throw new Error(`${model} must return ${batch.length} vectors of ${dimensions} dimensions`);
  }
}

/** Rejects as soon as the signal aborts; the result of the promise is then ignored. */
async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const value = await Promise.race([promise, aborted]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
