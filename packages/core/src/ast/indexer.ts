import { createChunkStore } from "../db/chunks.ts";
import { createCodeStore } from "../db/code.ts";
import type { Database } from "../db/sqlite.ts";
import { clearState, readBrokenConfigs, readState, writeState } from "../db/state.ts";
import type { RepoRoot } from "../fs/paths.ts";
import { WORKSPACE_MANIFEST, type FileIndexer } from "../fs/scan.ts";
import { chunkFile } from "../search/chunk.ts";
import { parseFile } from "./parse.ts";
import { createImportResolver, type ImportResolver, type ResolvedImport } from "./resolve.ts";

/**
 * Bump it whenever the same source could give different rows: a change in what is extracted, in how
 * imports resolve, in how a file is cut into chunks, in which content `inspectContent()` refuses, or
 * an `oxc-parser` upgrade that changes the tree. The next scan then parses every file again; chunks
 * that come out the same keep their embeddings.
 */
export const INDEXER_VERSION = "9";

const UNKNOWN_TARGET: ResolvedImport = { resolution: "unresolved", path: null };
const PATHS_NOT_APPLIED = "Could not be loaded; its path aliases are not applied";
const PACKAGES_NOT_FOUND = "Could not be understood; imports between its packages are external";
const NOTHING_PARSED = { symbols: [], imports: [], exports: [] };

/**
 * Fills `symbols`, `imports`, `exports` and `chunks`, and keeps import targets right as files come and
 * go.
 */
export function createCoreIndexer(db: Database, root: RepoRoot): FileIndexer {
  const store = createCodeStore(db);
  const chunks = createChunkStore(db);
  /** Made when a scan begins, since it reads the packages of the workspace. */
  let resolver: ImportResolver | undefined;
  const currentResolver = (): ImportResolver => (resolver ??= createImportResolver(root));
  /** Files whose imports were resolved during this scan, against the current tree. */
  let resolvedFiles = new Set<number>();
  let previousTreeState = readState(db, "tree_state");

  return {
    version: INDEXER_VERSION,

    begin(heartbeat) {
      resolver = createImportResolver(root, heartbeat);
      resolvedFiles = new Set();
      previousTreeState = readState(db, "tree_state");
    },

    index({ fileId, path, source, parseError }) {
      // From here until `finish()` the stored targets are a mix of two states of the tree. If the
      // scan is aborted, the missing state makes the next one resolve every import again.
      if (resolvedFiles.size === 0) clearState(db, "tree_state");

      const parsed =
        parseError === undefined ? parseFile(path, source) : { ...NOTHING_PARSED, parseError };
      const symbolIds = store.replace(fileId, parsed, ({ specifier, kind, isComputed }) =>
        isComputed ? UNKNOWN_TARGET : currentResolver().resolve(path, specifier, kind),
      );
      // After most syntax errors a file has no symbols, but its lines can still be searched.
      chunks.replace(fileId, path, chunkFile(path, source, parsed.symbols), symbolIds);
      resolvedFiles.add(fileId);
      return parsed.parseError === undefined ? {} : { parseError: parsed.parseError };
    },

    finish(treeState, heartbeat) {
      // Another version can resolve the same imports differently, and find other files broken.
      const state = `${INDEXER_VERSION}:${treeState}`;
      if (state !== previousTreeState) {
        resolveStoredImports(heartbeat);
        writeState(db, "broken_configs", JSON.stringify(currentResolver().brokenConfigs()));
      } else if (resolvedFiles.size > 0) {
        // What was broken still is, but the resolver has only seen the files that were parsed. A new
        // import in one of them can have led it to another broken file.
        const broken = new Set([...readBrokenConfigs(db), ...currentResolver().brokenConfigs()]);
        writeState(db, "broken_configs", JSON.stringify([...broken].toSorted()));
      }
      writeState(db, "tree_state", state);

      return readBrokenConfigs(db).map((path) => ({
        path,
        message: declaresPackages(path) ? PACKAGES_NOT_FOUND : PATHS_NOT_APPLIED,
      }));
    },
  };

  /**
   * Any import can be affected, not only broken ones: a new `utils.ts` takes over from
   * `utils/index.ts`. So all of them are resolved again, from the specifiers in the database.
   */
  function resolveStoredImports(heartbeat?: () => void): void {
    for (const stored of store.resolvableImports()) {
      heartbeat?.();
      if (resolvedFiles.has(stored.fileId)) continue;
      const target = currentResolver().resolve(stored.importer, stored.specifier, stored.kind);
      if (target.resolution !== stored.resolution || target.path !== stored.resolvedPath) {
        store.updateTarget(stored.id, target);
      }
    }
  }
}

/** Of all files that can be broken, the others are named `tsconfig.json` or `jsconfig.json`. */
function declaresPackages(path: string): boolean {
  return path === WORKSPACE_MANIFEST || path === "package.json";
}
