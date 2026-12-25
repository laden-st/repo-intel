import {
  createLazyEmbedder,
  IndexResultSchema,
  InterruptedError,
  openRepoRoot,
  updateIndex,
  type IndexResult,
  type SkipReason,
} from "@repo-intel/core";

import type { IndexCommand } from "../args.ts";
import { withInterrupt } from "../interrupt.ts";
import { log, logDownload, writeJson, writeText } from "../output.ts";

const EXIT_INTERRUPTED = 130;

export async function runIndex(options: IndexCommand): Promise<number> {
  const { offline, cacheDir, batchSize } = options;
  const root = openRepoRoot(options.repo);
  const embedder = createLazyEmbedder({ offline, cacheDir, onDownload: logDownload });
  const loadEmbedder = options.withVectors ? embedder.load : undefined;
  return withInterrupt(async (signal) => {
    try {
      const result = await updateIndex({
        root,
        dbPath: options.db,
        signal,
        loadEmbedder,
        batchSize,
        log,
      });
      if (options.json) writeJson(IndexResultSchema, result);
      else writeText(describe(result));
      return signal.aborted ? EXIT_INTERRUPTED : 0;
    } catch (error) {
      if (!(error instanceof InterruptedError)) throw error;
      log(error.message);
      return EXIT_INTERRUPTED;
    } finally {
      await embedder.dispose();
    }
  });
}

function describe({ scan, embed, embedError }: IndexResult): string {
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

  if (embed) lines.push(`Embedded ${embed.embedded} chunks`);
  else if (embedError !== null) lines.push("Search works by words only for what is not embedded");
  return lines.join("\n");
}
