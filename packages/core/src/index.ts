export { createCoreIndexer, INDEXER_VERSION } from "./ast/indexer.ts";
export * from "./contracts.ts";
export { openDatabase, type OpenDatabaseOptions, type OpenedDatabase } from "./db/open.ts";
export { Database } from "./db/sqlite.ts";
export {
  openRepoRoot,
  PathError,
  resolveInRepo,
  type RepoRoot,
  type ResolvedPath,
} from "./fs/paths.ts";
export { scanRepo, type FileIndexer, type ScanOptions, type SourceFile } from "./fs/scan.ts";
export { findImportCycles } from "./graph/cycles.ts";
export {
  getDependencyGraph,
  getFileDependencies,
  getFileDependents,
  getImpactRadius,
  type DependencyOptions,
} from "./graph/dependencies.ts";
export { resolveExportChain } from "./graph/exports.ts";
export { findSymbols, type FindSymbolsOptions } from "./graph/symbols.ts";
