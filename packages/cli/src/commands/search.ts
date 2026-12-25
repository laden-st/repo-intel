import {
  createTransformersEmbedder,
  openRepoRoot,
  searchCode,
  searchCodeHybrid,
  SearchResultSchema,
  TRANSFORMERS_SPACE,
  type Embedder,
  type SearchResult,
  type TransformersEmbedder,
} from "@repo-intel/core";

import type { SearchCommand } from "../args.ts";
import { locateIndex, openExisting } from "../location.ts";
import { log, writeJson, writeText } from "../output.ts";

export async function runSearch(options: SearchCommand): Promise<number> {
  const root = openRepoRoot(options.repo);
  const { db, vectors } = openExisting(locateIndex(root, options.db));
  const { embedder, dispose } = createLazyEmbedder(options);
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
    await dispose();
    db.close();
  }
}

/** Loads the model when a query is embedded, which the search only does if the index has vectors. */
function createLazyEmbedder({ offline, cacheDir }: SearchCommand): {
  embedder: Embedder;
  dispose(): Promise<void>;
} {
  let loaded: TransformersEmbedder | undefined;
  return {
    embedder: {
      ...TRANSFORMERS_SPACE,
      async embed(texts) {
        loaded ??= await createTransformersEmbedder({
          offline,
          ...(cacheDir !== undefined && { cacheDir }),
          onDownload: () =>
            log("Downloading the embedding model, about 23 MB, from huggingface.co"),
        });
        return loaded.embed(texts);
      },
    },
    dispose: async () => loaded?.dispose(),
  };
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
