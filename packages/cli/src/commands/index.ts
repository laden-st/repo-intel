import {
  CliIndexResultSchema,
  createTransformersEmbedder,
  embedPendingChunks,
  openDatabase,
  openRepoRoot,
  type CliIndexResult,
  type OpenedDatabase,
  type SkipReason,
} from "@repo-intel/core";

import type { IndexCommand } from "../args.ts";
import { withInterrupt, INTERRUPTED_MESSAGE } from "../interrupt.ts";
import { locateIndex, prepareIndexDirectory } from "../location.ts";
import { log, writeJson, writeText } from "../output.ts";
import { InterruptedError, scanIsolated } from "../scan/isolated.ts";

const EXIT_INTERRUPTED = 130;
const PROGRESS_INTERVAL_MS = 5000;

export async function runIndex(options: IndexCommand): Promise<number> {
  const root = openRepoRoot(options.repo);
  const location = locateIndex(root, options.db);
  prepareIndexDirectory(location, options.db === undefined);

  return withInterrupt(async (signal) => {
    // Opened with sqlite-vec even for --no-vectors: a deleted chunk has to take its vector along.
    const opened = openDatabase(location);
    try {
      let scan: Awaited<ReturnType<typeof scanIsolated>>;
      try {
        scan = await scanIsolated({ db: opened.db, location, root, signal });
      } catch (error) {
        if (!(error instanceof InterruptedError)) throw error;
        log(INTERRUPTED_MESSAGE);
        return EXIT_INTERRUPTED;
      }
      const embedding = await embed(opened, options, signal);
      const result: CliIndexResult = {
        scan: scan.result,
        restarts: scan.restarts,
        vectors: opened.vectors,
        ...embedding,
      };
      if (options.json) writeJson(CliIndexResultSchema, result);
      else writeText(describe(result));
      return signal.aborted ? EXIT_INTERRUPTED : 0;
    } finally {
      opened.db.close();
    }
  });
}

/** A failure here is reported and leaves the index usable: vectors are an addition to it. */
async function embed(
  { db, vectors }: OpenedDatabase,
  { withVectors, offline, cacheDir, batchSize }: IndexCommand,
  signal: AbortSignal,
): Promise<Pick<CliIndexResult, "embed" | "embedError">> {
  if (!withVectors) return { embed: null, embedError: null };
  try {
    if (vectors.vectorMode !== "available") throw new Error(vectors.reason);
    signal.throwIfAborted();
    const embedder = await createTransformersEmbedder({
      offline,
      ...(cacheDir !== undefined && { cacheDir }),
      onDownload: () => log("Downloading the embedding model, about 23 MB, from huggingface.co"),
    });
    try {
      let reportedAt = performance.now();
      const onProgress = (done: number, pending: number): void => {
        if (performance.now() - reportedAt < PROGRESS_INTERVAL_MS) return;
        reportedAt = performance.now();
        log(`Embedded ${done} of ${done + pending} chunks`);
      };
      const result = await embedPendingChunks({
        db,
        vectors,
        embedder,
        signal,
        onProgress,
        ...(batchSize !== undefined && { batchSize }),
      });
      return { embed: result, embedError: null };
    } finally {
      await embedder.dispose();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const embedError = signal.aborted ? INTERRUPTED_MESSAGE : reason;
    log(`Not all chunks have been embedded: ${embedError}`);
    return { embed: null, embedError };
  }
}

function describe({ scan, embed: embedded, embedError }: CliIndexResult): string {
  const lines = [
    `Indexed ${scan.indexed} files in ${(scan.durationMs / 1000).toFixed(1)} s: ` +
      `${scan.added} added, ${scan.changed} changed, ${scan.removed} removed, ${scan.parsed} parsed`,
  ];
  for (const { path, message } of scan.parseErrors) lines.push(`Not parsed: ${path}: ${message}`);
  for (const { path, message } of scan.warnings) lines.push(`Warning: ${path}: ${message}`);

  const reasons = new Map<SkipReason, number>();
  for (const { reason } of scan.skipped) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  const skipped = [...reasons].map(([reason, count]) => `${count} ${reason}`).join(", ");
  if (skipped) lines.push(`Skipped: ${skipped} (--json lists them)`);

  if (embedded) lines.push(`Embedded ${embedded.embedded} chunks`);
  else if (embedError !== null) lines.push("Search works by words only for what is not embedded");
  return lines.join("\n");
}
