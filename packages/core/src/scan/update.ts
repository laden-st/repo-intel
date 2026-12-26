import type { EmbedResult, IndexResult, VectorStatus } from "../contracts.ts";
import { locateIndex, prepareIndexDirectory } from "../db/location.ts";
import { openDatabase, type OpenedDatabase } from "../db/open.ts";
import type { RepoRoot } from "../fs/paths.ts";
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
  /** Gets progress and problems that do not stop the update. */
  log: (message: string) => void;
}

/**
 * Creates the index of a repository or brings it up to date: scans in a child process, then embeds what
 * is new. A failure to embed is reported in the result and leaves the index usable, because vectors
 * are an addition to it.
 *
 * Rejects with `InterruptedError` if the signal aborts the scan.
 */
export async function updateIndex({
  root,
  dbPath,
  signal,
  loadEmbedder,
  batchSize,
  log,
}: UpdateIndexOptions): Promise<IndexResult> {
  const location = locateIndex(root, dbPath);
  prepareIndexDirectory(location, dbPath === undefined);
  // Opened with sqlite-vec even if nothing is embedded: a deleted chunk has to take its vector along.
  const opened = openDatabase(location);
  try {
    const { result, restarts } = await scanIsolated({ db: opened.db, location, root, signal, log });
    const outcome = { scan: result, restarts, vectors: opened.vectors };
    if (!loadEmbedder) return { ...outcome, embed: null, embedError: null };
    try {
      const embed = await embedAll(opened, loadEmbedder, { signal, batchSize, log });
      return { ...outcome, embed, embedError: null };
    } catch (error) {
      const embedError = signal.aborted ? new InterruptedError().message : toMessage(error);
      log(`Not all chunks have been embedded: ${embedError}`);
      return { ...outcome, embed: null, embedError };
    }
  } finally {
    opened.db.close();
  }
}

async function embedAll(
  { db, vectors }: { db: OpenedDatabase["db"]; vectors: VectorStatus },
  loadEmbedder: () => Promise<Embedder>,
  { signal, batchSize, log }: Pick<UpdateIndexOptions, "signal" | "batchSize" | "log">,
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
