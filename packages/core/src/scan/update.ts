import { existsSync } from "node:fs";

import type { EmbedResult, IndexResult, VectorStatus } from "../contracts.ts";
import { locateIndex, prepareIndexDirectory } from "../db/location.ts";
import { lockIndex } from "../db/lock.ts";
import { openDatabase, type OpenedDatabase } from "../db/open.ts";
import { PathError, type RepoRoot } from "../fs/paths.ts";
import { embedPendingChunks } from "../search/embed.ts";
import type { Embedder } from "../search/embedder.ts";
import { InterruptedError, scanIsolated } from "./isolated.ts";

const PROGRESS_INTERVAL_MS = 5000;
const CAN_BE_STOPPED = "If it is stopped, the next run goes on from there";

export interface UpdateIndexOptions {
  root: RepoRoot;
  /** Path of the index, if it is not the default one. */
  dbPath?: string | undefined;
  signal: AbortSignal;
  /** Gets the model. Without it, nothing is embedded. The caller frees the model. */
  loadEmbedder?: (() => Promise<Embedder>) | undefined;
  /** Chunks to embed at a time. */
  batchSize?: number | undefined;
  /** Asked while embedding, after each batch. If true, the rest is left for the next update. */
  isPaused?: (() => boolean) | undefined;
  /** Gets progress and problems that do not stop the update. */
  log: (message: string) => void;
}

/**
 * Creates the index of a repository or brings it up to date: scans in a child process, then embeds what
 * is new. A failure to embed is reported in the result and leaves the index usable, because vectors
 * are an addition to it.
 *
 * Rejects with `InterruptedError` if the signal aborts the scan, and with `IndexBusyError` if the index is
 * being updated already, by this program or another one.
 */
export async function updateIndex({
  root,
  dbPath,
  signal,
  loadEmbedder,
  batchSize,
  isPaused,
  log,
}: UpdateIndexOptions): Promise<IndexResult> {
  // It can be gone since it was opened. The directory of the index would bring it back, but empty.
  if (!existsSync(root.path)) throw new PathError("NOT_FOUND", root.path);
  const location = locateIndex(root, dbPath);
  prepareIndexDirectory(location, dbPath === undefined);
  const unlock = lockIndex(location);
  let opened: OpenedDatabase | undefined;
  try {
    // Opened with sqlite-vec even if nothing is embedded: a deleted chunk has to take its vector along.
    opened = openDatabase(location);
    const { result, restarts } = await scanIsolated({ db: opened.db, location, root, signal, log });
    const outcome = { scan: result, restarts, vectors: opened.vectors };
    if (!loadEmbedder) return { ...outcome, embed: null, embedError: null };
    try {
      const embed = await embedAll(opened, loadEmbedder, { signal, batchSize, isPaused, log });
      return { ...outcome, embed, embedError: null };
    } catch (error) {
      const embedError = signal.aborted ? new InterruptedError().message : toMessage(error);
      log(`Not all chunks have been embedded: ${embedError}`);
      return { ...outcome, embed: null, embedError };
    }
  } finally {
    opened?.db.close();
    unlock();
  }
}

async function embedAll(
  { db, vectors }: { db: OpenedDatabase["db"]; vectors: VectorStatus },
  loadEmbedder: () => Promise<Embedder>,
  {
    signal,
    batchSize,
    isPaused,
    log,
  }: Pick<UpdateIndexOptions, "signal" | "batchSize" | "isPaused" | "log">,
): Promise<EmbedResult> {
  if (vectors.vectorMode !== "available") throw new Error(vectors.reason);
  signal.throwIfAborted();
  // Before anything is written: without a model, the vectors of another one stay as they are.
  const embedder = await loadEmbedder();
  const startedAt = performance.now();
  let reportedAt = startedAt;
  const onProgress = (done: number, pending: number): void => {
    const now = performance.now();
    if (now - reportedAt < PROGRESS_INTERVAL_MS) return;
    const progress = describeProgress(done, pending, now - startedAt);
    log(reportedAt === startedAt ? `${progress}. ${CAN_BE_STOPPED}` : progress);
    reportedAt = now;
  };
  return embedPendingChunks({
    db,
    vectors,
    embedder,
    signal,
    isPaused,
    onProgress,
    ...(batchSize !== undefined && { batchSize }),
  });
}

/** The rest is expected to take as long for each chunk as what is done. */
export function describeProgress(done: number, pending: number, elapsedMs: number): string {
  const progress = `Embedded ${done} of ${done + pending} chunks`;
  if (done === 0 || pending === 0) return progress;
  const seconds = Math.ceil(((elapsedMs / done) * pending) / 1000);
  const left = seconds < 100 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
  return `${progress}, about ${left} left`;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
