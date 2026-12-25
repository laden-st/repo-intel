import {
  createLazyEmbedder,
  locateIndex,
  openExistingIndex,
  openRepoRoot,
  searchCode,
  searchCodeHybrid,
  SearchResultSchema,
  type SearchResult,
} from "@repo-intel/core";

import type { SearchCommand } from "../args.ts";
import { log, logDownload, writeJson, writeText } from "../output.ts";

export async function runSearch(options: SearchCommand): Promise<number> {
  const { offline, cacheDir } = options;
  const root = openRepoRoot(options.repo);
  const { db, vectors } = openExistingIndex(locateIndex(root, options.db));
  // The model is loaded when a query is embedded, which the search only does if the index has vectors.
  const embedder = createLazyEmbedder({ offline, cacheDir, onDownload: logDownload });
  try {
    const result = options.withVectors
      ? await searchCodeHybrid(db, options.query, { ...options.filter, vectors, embedder })
      : searchCode(db, options.query, options.filter);
    if (options.withVectors && result.mode === "fts-only") {
      log(`Searched by words only: ${result.vectorReason}`);
    }
    if (options.json) writeJson(SearchResultSchema, result);
    else writeText(describe(result));
    return 0;
  } finally {
    await embedder.dispose();
    db.close();
  }
}

function describe({ hits }: SearchResult): string {
  if (hits.length === 0) return "Nothing found";
  return hits
    .map(({ path, startLine, endLine, symbolName, matchedBy, snippet }) => {
      const title = [`${path}:${startLine}-${endLine}`, symbolName, `[${matchedBy}]`]
        .filter(Boolean)
        .join("  ");
      return `${title}\n${snippet.replaceAll(/^/gm, "    ")}`;
    })
    .join("\n\n");
}
