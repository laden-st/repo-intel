import * as z from "zod";

import { RepoPathSchema } from "../contracts.ts";
import { createChunkStore } from "../db/chunks.ts";
import { createCodeStore } from "../db/code.ts";
import type { Database } from "../db/sqlite.ts";
import { clearState, readState, writeState } from "../db/state.ts";
import type { RepoRoot } from "../fs/paths.ts";
import type { FileIndexer } from "../fs/scan.ts";
import { chunkFile } from "../search/chunk.ts";
import { parseFile } from "./parse.ts";
import { createImportResolver, type ImportResolver, type ResolvedImport } from "./resolve.ts";

/**
 * Bump it whenever the same source could give different rows: a change in what is extracted, in how
 * imports resolve, in how a file is cut into chunks, in which content `inspectContent()` refuses, or
 * an `oxc-parser` upgrade that changes the tree. The next scan then parses every file again; chunks
 * that come out the same keep their embeddings.
 */
export const INDEXER_VERSION = "2";

const UNKNOWN_TARGET: ResolvedImport = { resolution: "unresolved", path: null };

/**
 * Fills `symbols`, `imports`, `exports` and `chunks`, and keeps import targets right as files come and
 * go.
 */
export function createCoreIndexer(db: Database, root: RepoRoot): FileIndexer {
  const store = createCodeStore(db);
  const chunks = createChunkStore(db);
  let resolver: ImportResolver = createImportResolver(root);
  /** Files whose imports were resolved during this scan, against the current tree. */
  let resolvedFiles = new Set<number>();
  let previousTreeState = readState(db, "tree_state");

  return {
    version: INDEXER_VERSION,

    begin() {
      resolver = createImportResolver(root);
      resolvedFiles = new Set();
      previousTreeState = readState(db, "tree_state");
    },

    index({ fileId, path, source }) {
      // From here until `finish()` the stored targets are a mix of two states of the tree. If the
      // scan is aborted, the missing state makes the next one resolve every import again.
      if (resolvedFiles.size === 0) clearState(db, "tree_state");

      const parsed = parseFile(path, source);
      const symbolIds = store.replace(fileId, parsed, ({ specifier, kind, isComputed }) =>
        isComputed ? UNKNOWN_TARGET : resolver.resolve(path, specifier, kind),
      );
      // A file with a syntax error has no symbols, but its lines can still be searched.
      chunks.replace(fileId, path, chunkFile(path, source, parsed.symbols), symbolIds);
      resolvedFiles.add(fileId);
      return parsed.parseError === undefined ? {} : { parseError: parsed.parseError };
    },

    finish(treeState) {
      if (treeState !== previousTreeState) {
        resolveStoredImports();
        writeState(db, "broken_configs", JSON.stringify(resolver.brokenConfigs()));
      }
      writeState(db, "tree_state", treeState);

      const brokenConfigs: unknown = JSON.parse(readState(db, "broken_configs") ?? "[]");
      return z
        .array(RepoPathSchema)
        .parse(brokenConfigs)
        .map((path) => ({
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
