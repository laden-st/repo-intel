import {
  createLazyEmbedder,
  IndexResultSchema,
  openRepoRoot,
  watchIndex,
  type IndexResult,
} from "@repo-intel/core";

import type { IndexCommand } from "../args.ts";
import { withInterrupt } from "../interrupt.ts";
import { log, logDownload, writeJsonLine, writeText } from "../output.ts";
import { describe, describeScan } from "./index.ts";

/** Ends with 0 after Ctrl+C, like the servers: there is no other way to end it. */
export async function runWatch(options: IndexCommand): Promise<number> {
  const { offline, cacheDir, batchSize } = options;
  const root = openRepoRoot(options.repo);
  const embedder = createLazyEmbedder({ offline, cacheDir, onDownload: logDownload });
  let last: IndexResult | undefined;
  const onUpdate = (result: IndexResult): void => {
    if (last && !isWorthTelling(result, last)) return;
    if (options.json) writeJsonLine(IndexResultSchema, result);
    else if (last) writeText(describeUpdate(result));
    else writeText(describe(result));
    last = result;
  };
  return withInterrupt(async (signal) => {
    try {
      await watchIndex({
        root,
        dbPath: options.db,
        signal,
        loadEmbedder: options.withVectors ? embedder.load : undefined,
        batchSize,
        log,
        onUpdate,
      });
      log("Stopped");
      return 0;
    } finally {
      await embedder.dispose();
    }
  });
}

/** Many changes make no difference, such as a file that was saved as it was. */
function isWorthTelling({ scan, embed }: IndexResult, last: IndexResult): boolean {
  return (
    scan.added + scan.changed + scan.removed > 0 ||
    (embed !== null && embed.embedded > 0) ||
    JSON.stringify(scan.warnings) !== JSON.stringify(last.scan.warnings)
  );
}

function describeUpdate(result: IndexResult): string {
  const lines = describeScan(result);
  const { embed } = result;
  if (embed && embed.embedded > 0) {
    const rest = embed.pending > 0 ? `, ${embed.pending} left` : "";
    lines.push(`Embedded ${embed.embedded} chunks${rest}`);
  }
  return lines.join("\n");
}
