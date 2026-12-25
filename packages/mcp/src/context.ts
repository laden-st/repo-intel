import {
  createLazyEmbedder,
  locateIndex,
  openIndexReader,
  openRepoRoot,
  searchCode,
  searchCodeHybrid,
  TRANSFORMERS_SPACE,
  type Embedder,
  type IndexReader,
  type RepoRoot,
  type SearchOptions,
  type SearchResult,
} from "@repo-intel/core";

import type { Log } from "./errors.ts";
import { readLlmAccess, type LlmAccess } from "./llm.ts";

export interface ContextOptions {
  repoRoot: string;
  /** Path of the index, if it is not the default one. */
  dbPath?: string | undefined;
  /** Whether to use vectors if the index has any. Default: true. */
  vectors?: boolean;
  /** Never use the network: `explain_with_llm` is then not available, even with a key. */
  offline?: boolean;
  /** Where the embedding model is kept. It is never downloaded from here. */
  cacheDir?: string | undefined;
  /** Where the settings of the language model come from. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Gets progress and problems. It must not write to stdout, which can belong to the protocol. */
  log: Log;
  /** Only tests change these. */
  fetch?: typeof fetch;
  embedder?: Embedder;
}

/** What requests share, whatever the transport: a server is made for each request or connection. */
export interface RepoIntelContext {
  root: RepoRoot;
  dbPath: string | undefined;
  reader: IndexReader;
  /** Gets the embedding model; undefined if vectors are not wanted. */
  loadEmbedder: (() => Promise<Embedder>) | undefined;
  llm: LlmAccess;
  fetch: typeof fetch;
  log: Log;
  close(): Promise<void>;
}

/** Fails if there is no index: a server must not answer from an empty one. */
export function openContext({
  repoRoot,
  dbPath,
  vectors = true,
  offline = false,
  cacheDir,
  env = process.env,
  log,
  fetch = globalThis.fetch,
  embedder,
}: ContextOptions): RepoIntelContext {
  const root = openRepoRoot(repoRoot);
  const reader = openIndexReader(
    locateIndex(root, dbPath),
    vectors ? {} : { vectorExtension: false },
  );
  // `repo-intel index` downloads the model. A server would do it in the middle of a question.
  const model = createLazyEmbedder({ offline: true, cacheDir });
  const loadEmbedder = async (): Promise<Embedder> => {
    if (embedder) return embedder;
    try {
      return await model.load();
    } catch (error) {
      log(`The embedding model could not be loaded: ${String(error)}`);
      // Clients see this message. That of the cause names directories.
      throw new Error('The embedding model could not be loaded. "repo-intel index" downloads it', {
        cause: error,
      });
    }
  };
  return {
    root,
    dbPath,
    reader,
    loadEmbedder: vectors ? loadEmbedder : undefined,
    llm: offline ? { reason: "The server was started with --offline" } : readLlmAccess(env),
    fetch,
    log,
    async close() {
      reader.close();
      await model.dispose();
    },
  };
}

export interface IndexSearchOptions extends SearchOptions {
  /** Search by words only. */
  ftsOnly?: boolean | undefined;
}

/** Searches with vectors if the index has them, and otherwise says why it did not. */
export function searchIndex(
  { reader, loadEmbedder }: Pick<RepoIntelContext, "reader" | "loadEmbedder">,
  query: string,
  { ftsOnly = false, ...options }: IndexSearchOptions,
): Promise<SearchResult> {
  return reader.use(async ({ db, vectors }) => {
    if (ftsOnly || !loadEmbedder) return searchCode(db, query, options);
    const embedder: Embedder = {
      ...TRANSFORMERS_SPACE,
      embed: async (texts) => (await loadEmbedder()).embed(texts),
    };
    return searchCodeHybrid(db, query, { ...options, vectors, embedder });
  });
}
