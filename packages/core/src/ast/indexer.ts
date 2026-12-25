import { createCodeStore } from "../db/code.ts";
import type { Database } from "../db/sqlite.ts";
import type { RepoRoot } from "../fs/paths.ts";
import type { FileIndexer } from "../fs/scan.ts";
import { parseFile } from "./parse.ts";
import { createImportResolver, type ImportResolver, type ResolvedImport } from "./resolve.ts";

/**
 * Bump it whenever the same source could give different rows: a change in what is extracted, in how
 * imports resolve, in which content `inspectContent()` refuses, or an `oxc-parser` upgrade that
 * changes the tree. The next scan then parses every file again.
 */
export const INDEXER_VERSION = "1";

/** State of the tree that all stored import targets were resolved against. */
const TREE_STATE = "tree_state";
const BROKEN_CONFIGS = "broken_configs";

const UNKNOWN_TARGET: ResolvedImport = { resolution: "unresolved", path: null };

/** Fills `symbols`, `imports` and `exports`, and keeps import targets right as files come and go. */
export function createCoreIndexer(db: Database, root: RepoRoot): FileIndexer {
  const store = createCodeStore(db);
  let resolver: ImportResolver = createImportResolver(root);
  /** Files whose imports were resolved during this scan, against the current tree. */
  let resolvedFiles = new Set<number>();
  let previousTreeState = store.readState(TREE_STATE);

  return {
    version: INDEXER_VERSION,

    begin() {
      resolver = createImportResolver(root);
      resolvedFiles = new Set();
      previousTreeState = store.readState(TREE_STATE);
    },

    index({ fileId, path, source }) {
      // From here until `finish()` the stored targets are a mix of two states of the tree. If the
      // scan is aborted, the missing state makes the next one resolve every import again.
      if (resolvedFiles.size === 0) store.clearState(TREE_STATE);

      const parsed = parseFile(path, source);
      store.replace(fileId, parsed, ({ specifier, kind, isComputed }) =>
        isComputed ? UNKNOWN_TARGET : resolver.resolve(path, specifier, kind),
      );
      resolvedFiles.add(fileId);
      return parsed.parseError === undefined ? {} : { parseError: parsed.parseError };
    },

    finish(treeState) {
      if (treeState !== previousTreeState) {
        resolveStoredImports();
        store.writeState(BROKEN_CONFIGS, JSON.stringify(resolver.brokenConfigs()));
      }
      store.writeState(TREE_STATE, treeState);

      const brokenConfigs = JSON.parse(store.readState(BROKEN_CONFIGS) ?? "[]") as string[];
      return brokenConfigs.map((path) => ({
        path,
        message: "Could not be loaded; its path aliases are not applied",
      }));
    },
  };

  /**
   * Any import can be affected, not only broken ones: a new `utils.ts` takes over from
   * `utils/index.ts`. So all of them are resolved again, from the specifiers in the database.
   */
  function resolveStoredImports(): void {
    for (const stored of store.resolvableImports()) {
      if (resolvedFiles.has(stored.fileId)) continue;
      const target = resolver.resolve(stored.importer, stored.specifier, stored.kind);
      if (target.resolution !== stored.resolution || target.path !== stored.resolvedPath) {
        store.updateTarget(stored.id, target);
      }
    }
  }
}
