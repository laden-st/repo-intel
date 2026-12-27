export { createCoreIndexer, INDEXER_VERSION } from "./ast/indexer.ts";
export * from "./contracts.ts";
export { locateIndex, openExistingIndex } from "./db/location.ts";
export { IndexBusyError } from "./db/lock.ts";
export { openDatabase, type OpenDatabaseOptions, type OpenedDatabase } from "./db/open.ts";
export { openIndexReader, type IndexReader } from "./db/reader.ts";
export { Database } from "./db/sqlite.ts";
export { getIndexStatus } from "./db/status.ts";
export {
  openRepoRoot,
  PathError,
  resolveInRepo,
  type RepoRoot,
  type ResolvedPath,
} from "./fs/paths.ts";
export {
  recordUnparsable,
  scanRepo,
  type FileChange,
  type FileIndexer,
  type ScanOptions,
  type SourceFile,
  type UnparsableFile,
} from "./fs/scan.ts";
export { findImportCycles } from "./graph/cycles.ts";
export {
  getDependencyGraph,
  getFileDependencies,
  getFileDependents,
  getImpactRadius,
  type DependencyOptions,
} from "./graph/dependencies.ts";
export { getDiffImpact, type DiffOptions } from "./graph/diff.ts";
export { resolveExportChain } from "./graph/exports.ts";
export { findSymbols, MAX_SYMBOL_LIMIT, type FindSymbolsOptions } from "./graph/symbols.ts";
export { InterruptedError, scanIsolated, type IsolatedScanOptions } from "./scan/isolated.ts";
export { updateIndex, type UpdateIndexOptions } from "./scan/update.ts";
export { watchIndex, type WatchIndexOptions } from "./scan/watch.ts";
export { validateCitation } from "./search/citation.ts";
export { embedPendingChunks, MAX_BATCH_SIZE, type EmbedOptions } from "./search/embed.ts";
export {
  createLazyEmbedder,
  createTransformersEmbedder,
  TRANSFORMERS_SPACE,
  type Embedder,
  type LazyEmbedder,
  type TransformersEmbedder,
  type TransformersEmbedderOptions,
} from "./search/embedder.ts";
export { getExcerpts, getFileExcerpts } from "./search/excerpts.ts";
export { escapeControls } from "./terminal.ts";
export {
  MAX_SEARCH_LIMIT,
  parseSearchOptions,
  searchCode,
  searchCodeHybrid,
  type HybridSearchOptions,
  type SearchOptions,
} from "./search/search.ts";
export { VERSION } from "./version.ts";
