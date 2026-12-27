import { posix } from "node:path";

import { DiffImpactSchema, type DiffImpact } from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import type { RepoRoot } from "../fs/paths.ts";
import { findChanges } from "../git/changes.ts";
import { assertDepth, collectDependents, type DependencyOptions } from "./dependencies.ts";

export interface DiffOptions extends DependencyOptions {
  db: Database;
  root: RepoRoot;
  /**
   * The name of a commit, such as `main` or `HEAD~2`. The working tree is compared with the last commit that
   * it has in common with `HEAD`, so that what others did there since then does not count. Default: `HEAD`.
   */
  base?: string | undefined;
  /** Default: no limit. */
  maxDepth?: number | undefined;
  signal: AbortSignal;
}

/**
 * The files that the changes in the working tree can affect: what is not committed, and with `base` also
 * the commits since then. The answer comes from the index, so it is as good as the index is up to date.
 */
export async function getDiffImpact({
  db,
  root,
  base = "HEAD",
  maxDepth = Number.POSITIVE_INFINITY,
  includeTypeOnly = true,
  signal,
}: DiffOptions): Promise<DiffImpact> {
  assertDepth(maxDepth);
  const indexed = selectPaths(db, "SELECT path FROM files");
  const imported = selectPaths(
    db,
    "SELECT DISTINCT resolved_path AS path FROM imports WHERE resolved_path IS NOT NULL",
  );
  const broken = findBrokenImports(db, includeTypeOnly);
  const known = new Map([...indexed, ...imported].map((path) => [fold(path), path]));
  const isImported = (path: string): boolean => known.has(fold(path)) || broken.has(toStem(path));
  const found = await findChanges({ root, base, indexed, isImported, signal });

  const importers = found.changes.flatMap(({ path, change }) =>
    change === "deleted" ? [...(broken.get(toStem(path)) ?? [])] : [],
  );
  const changed = found.changes.map(({ path: name, change }) => {
    // For what is not on the disk any more, the commit can have another spelling than the index.
    const path = known.get(fold(name)) ?? name;
    const isKnown = known.has(fold(name)) || (change === "deleted" && broken.has(toStem(name)));
    return { path, change, isKnown };
  });
  const paths = changed.map(({ path }) => path);
  const impacted = collectDependents(db, paths, maxDepth, { includeTypeOnly }, importers);
  return DiffImpactSchema.parse({ base: found.base, changed, impacted });
}

function selectPaths(db: Database, sql: string): Set<string> {
  return new Set(
    db
      .prepare(sql)
      .all()
      .map((row) => String(row["path"])),
  );
}

/** Names that are the same file for the system. */
function fold(path: string): string {
  return process.platform === "linux" ? path : path.toLowerCase();
}

/** What an import can leave out of a path: `./x`, `./x.js` and `./x/index` can all mean `x/index.ts`. */
function toStem(path: string): string {
  return fold(path)
    .replace(/(?:\.d)?\.[cm]?[jt]sx?$/, "")
    .replace(/(?:^|\/)index$/, "");
}

/**
 * The imports that lead nowhere: by the stem of what they name, the files that have them. Once a file is gone and
 * the index up to date again, this is all that it still knows. Relative paths are looked at, but not
 * aliases and names of packages.
 */
function findBrokenImports(db: Database, includeTypeOnly: boolean): Map<string, Set<string>> {
  const importers = new Map<string, Set<string>>();
  const rows = db
    .prepare(
      `SELECT DISTINCT files.path, specifier FROM imports JOIN files ON files.id = file_id
       WHERE resolution = 'unresolved' AND is_computed = 0 AND specifier LIKE '.%'
         AND (is_type_only = 0 OR ?)`,
    )
    .all(Number(includeTypeOnly));
  for (const row of rows) {
    const importer = String(row["path"]);
    const specifier = String(row["specifier"]).replace(/[?#].*$/s, "");
    const target = posix.join(posix.dirname(importer), specifier).replace(/^\.?\/?$|\/$/, "");
    const stem = toStem(target);
    const known = importers.get(stem);
    if (known) known.add(importer);
    else importers.set(stem, new Set([importer]));
  }
  return importers;
}
