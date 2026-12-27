import {
  DependencyGraphSchema,
  FileDependencySchema,
  FileDependentSchema,
  ImpactedFileSchema,
  type DependencyGraph,
  type FileDependency,
  type FileDependent,
  type ImpactedFile,
} from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import { PathError } from "../fs/paths.ts";

export interface DependencyOptions {
  /** Whether to follow imports that are erased at compile time. Default: true. */
  includeTypeOnly?: boolean;
}

/** What a file imports, in source order: files, packages, builtins and unresolved specifiers. */
export function getFileDependencies(
  db: Database,
  path: string,
  { includeTypeOnly = true }: DependencyOptions = {},
): FileDependency[] {
  assertIndexed(db, path);
  return db
    .prepare(
      `SELECT imports.*, resolved_path AS path
       FROM imports JOIN files ON files.id = file_id
       WHERE files.path = ? AND (is_type_only = 0 OR ?)
       ORDER BY imports.id`,
    )
    .all(path, Number(includeTypeOnly))
    .map((row) =>
      FileDependencySchema.parse({
        ...importFields(row),
        path: row["path"],
        resolution: row["resolution"],
      }),
    );
}

/** The imports that lead to a file, by importing file. */
export function getFileDependents(
  db: Database,
  path: string,
  { includeTypeOnly = true }: DependencyOptions = {},
): FileDependent[] {
  const rows = db
    .prepare(
      `SELECT imports.*, files.path
       FROM imports JOIN files ON files.id = file_id
       WHERE resolved_path = ? AND (is_type_only = 0 OR ?)
       ORDER BY files.path, imports.id`,
    )
    .all(path, Number(includeTypeOnly));
  // A file that is not indexed, such as JSON, is known only through its dependents.
  if (rows.length === 0) assertKnown(db, path);
  return rows.map((row) => FileDependentSchema.parse({ ...importFields(row), path: row["path"] }));
}

/** Every indexed file and the imports between files, sorted by path. */
export function getDependencyGraph(
  db: Database,
  { includeTypeOnly = true }: DependencyOptions = {},
): DependencyGraph {
  const edges = db
    .prepare(
      `SELECT files.path AS "from", resolved_path AS "to",
              json_group_array(DISTINCT kind) AS kinds, min(is_type_only) AS is_type_only
       FROM imports JOIN files ON files.id = file_id
       WHERE resolved_path IS NOT NULL AND (is_type_only = 0 OR ?)
       GROUP BY files.path, resolved_path
       ORDER BY files.path, resolved_path`,
    )
    .all(Number(includeTypeOnly))
    .map((row) => ({
      from: row["from"],
      to: row["to"],
      kinds: (JSON.parse(String(row["kinds"])) as string[]).toSorted(),
      isTypeOnly: row["is_type_only"] === 1,
    }));
  const nodes = db
    .prepare(
      `SELECT path, language FROM files
       UNION
       SELECT resolved_path, NULL FROM imports
       WHERE resolved_path IS NOT NULL AND (is_type_only = 0 OR ?)
         AND resolved_path NOT IN (SELECT path FROM files)
       ORDER BY path`,
    )
    .all(Number(includeTypeOnly));
  return DependencyGraphSchema.parse({ nodes, edges });
}

/**
 * The files that a change in `path` can affect: its dependents, their dependents and so on, up to
 * `maxDepth` imports away. Sorted by depth, then by path; the file itself is not listed.
 */
export function getImpactRadius(
  db: Database,
  path: string,
  maxDepth: number = Number.POSITIVE_INFINITY,
  { includeTypeOnly = true }: DependencyOptions = {},
): ImpactedFile[] {
  assertDepth(maxDepth);
  assertKnown(db, path);
  return collectDependents(db, [path], maxDepth, { includeTypeOnly });
}

export function assertDepth(maxDepth: number): void {
  if (maxDepth !== Number.POSITIVE_INFINITY && !(Number.isInteger(maxDepth) && maxDepth >= 1)) {
    throw new RangeError(`maxDepth must be a positive integer or Infinity, got ${maxDepth}`);
  }
}

/**
 * The same for several files at once, with the distance to the closest one. `direct` are files that count
 * as importers of one of them, although no stored import says so.
 */
export function collectDependents(
  db: Database,
  paths: Iterable<string>,
  maxDepth: number,
  { includeTypeOnly = true }: DependencyOptions = {},
  direct: Iterable<string> = [],
): ImpactedFile[] {
  const selectImporters = db.prepare(
    `SELECT DISTINCT files.path
     FROM imports JOIN files ON files.id = file_id
     WHERE resolved_path = ? AND (is_type_only = 0 OR ?)`,
  );
  const visited = new Set(paths);
  const impacted: ImpactedFile[] = [];
  let frontier = [...visited];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: string[] = [];
    const add = (importer: string): void => {
      if (visited.has(importer)) return;
      visited.add(importer);
      next.push(importer);
    };
    if (depth === 1) for (const importer of direct) add(importer);
    for (const target of frontier) {
      for (const row of selectImporters.all(target, Number(includeTypeOnly))) {
        add(String(row["path"]));
      }
    }
    frontier = next.toSorted();
    for (const file of frontier) impacted.push(ImpactedFileSchema.parse({ path: file, depth }));
  }
  return impacted;
}

function importFields(row: Record<string, unknown>) {
  return {
    specifier: row["specifier"],
    kind: row["kind"],
    isTypeOnly: row["is_type_only"] === 1,
    importedNames: JSON.parse(String(row["imported_names"])),
    line: row["line"],
    endLine: row["end_line"],
  };
}

function assertIndexed(db: Database, path: string): void {
  if (!db.prepare("SELECT 1 FROM files WHERE path = ?").get(path)) {
    throw new PathError("NOT_INDEXED", path);
  }
}

/** Indexed, or imported by an indexed file. */
function assertKnown(db: Database, path: string): void {
  if (!db.prepare("SELECT 1 FROM imports WHERE resolved_path = ? LIMIT 1").get(path)) {
    assertIndexed(db, path);
  }
}
