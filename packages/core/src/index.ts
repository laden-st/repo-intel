export { createCoreIndexer, INDEXER_VERSION } from "./ast/indexer.ts";
export * from "./contracts.ts";
export { openDatabase, type OpenDatabaseOptions, type OpenedDatabase } from "./db/open.ts";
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
export { resolveExportChain } from "./graph/exports.ts";
export { findSymbols, MAX_SYMBOL_LIMIT, type FindSymbolsOptions } from "./graph/symbols.ts";
export { validateCitation } from "./search/citation.ts";
export { embedPendingChunks, MAX_BATCH_SIZE, type EmbedOptions } from "./search/embed.ts";
export {
  createTransformersEmbedder,
  TRANSFORMERS_SPACE,
  type Embedder,
  type TransformersEmbedder,
  type TransformersEmbedderOptions,
} from "./search/embedder.ts";
export {
  MAX_SEARCH_LIMIT,
  parseSearchOptions,
  searchCode,
  searchCodeHybrid,
  type HybridSearchOptions,
  type SearchOptions,
} from "./search/search.ts";
