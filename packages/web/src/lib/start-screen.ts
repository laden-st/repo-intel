import type { DependencyGraph } from "@repo-intel/core/contracts";

import type { Part } from "./graph.ts";

/** With more indexed files than this, the page starts with a few places to begin at, not with the graph. */
export const START_LIMIT = 100;
/** Rows of each list. */
export const START_ROWS = 10;
/** How much is shown around the file that is opened first: more can be most of the repository. */
export const START_HOPS = 1;

/** A directory that holds this share of all files says nothing. The ones in it are listed instead. */
const DOMINANT_SHARE = 0.8;
/** But only if they hold this share of its files. */
const NESTED_SHARE = 0.5;

const SIDE_DIRECTORIES = new Set(["__tests__", "test", "tests", "scripts", "e2e"]);
const SIDE_NAME = /\.(?:test|spec|config)\.|\.d\.[cm]?ts$/i;

/** A test, a script or a configuration: nothing imports them, and that says nothing. */
export function isSideFile(path: string): boolean {
  const segments = path.split("/");
  const name = segments.pop() ?? "";
  return (
    SIDE_NAME.test(name) || segments.some((segment) => SIDE_DIRECTORIES.has(segment.toLowerCase()))
  );
}

export function listIndexed({ nodes }: DependencyGraph): string[] {
  return nodes.filter(({ language }) => language !== null).map(({ path }) => path);
}

/** Indexed files that import nothing in this graph and that nothing in it imports. */
export function findIsolated(graph: DependencyGraph): Set<string> {
  const connected = new Set(graph.edges.flatMap(({ from, to }) => [from, to]));
  return new Set(listIndexed(graph).filter((path) => !connected.has(path)));
}

export interface RankedPath {
  path: string;
  count: number;
}

export interface Ranking {
  /** At most `START_ROWS`. */
  rows: RankedPath[];
  total: number;
}

export interface StartScreen {
  /** With the number of files that they import. */
  unimported: Ranking;
  /** With the number of files that import them. */
  mostUsed: Ranking;
  /** With a slash at the end and the number of indexed files. */
  folders: Ranking;
}

export function createStartScreen(graph: DependencyGraph): StartScreen {
  const importers = new Map<string, number>();
  const imported = new Map<string, number>();
  for (const { from, to } of graph.edges) {
    // A file that imports itself is still imported by no other.
    if (from === to) continue;
    imported.set(from, (imported.get(from) ?? 0) + 1);
    importers.set(to, (importers.get(to) ?? 0) + 1);
  }
  const indexed = listIndexed(graph);
  return {
    unimported: rank(
      indexed
        .filter((path) => !importers.has(path) && !isSideFile(path))
        .map((path) => ({ path, count: imported.get(path) ?? 0 })),
    ),
    mostUsed: rank(
      indexed.flatMap((path) => {
        const count = importers.get(path);
        return count === undefined ? [] : [{ path, count }];
      }),
    ),
    folders: rank(groupByFolder(indexed)),
  };
}

function rank(entries: readonly RankedPath[]): Ranking {
  const sorted = entries.toSorted(
    (a, b) => b.count - a.count || (a.path < b.path ? -1 : Number(a.path > b.path)),
  );
  return { rows: sorted.slice(0, START_ROWS), total: entries.length };
}

/**
 * The top directories. One that holds nearly everything, such as `packages/`, makes way for those in it, as
 * often as needed, unless most of its files are not in any of them.
 */
function groupByFolder(paths: readonly string[]): RankedPath[] {
  let folders = countFolders(paths, "");
  for (;;) {
    const dominant = folders.find(({ count }) => count >= paths.length * DOMINANT_SHARE);
    if (!dominant) return folders;
    const nested = countFolders(paths, dominant.path);
    const held = nested.reduce((sum, { count }) => sum + count, 0);
    if (held < dominant.count * NESTED_SHARE) return folders;
    folders = [...folders.filter((folder) => folder !== dominant), ...nested];
  }
}

/** The directories directly in `parent`, with all files below them. */
function countFolders(paths: readonly string[], parent: string): RankedPath[] {
  const counts = new Map<string, number>();
  for (const path of paths) {
    if (!path.startsWith(parent)) continue;
    const end = path.indexOf("/", parent.length) + 1;
    if (end === 0) continue;
    const folder = path.slice(0, end);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts].map(([path, count]) => ({ path, count }));
}

/** What the page shows of the graph. */
export interface ViewState {
  part: Part;
  /** The file that was selected when the part was chosen. */
  path: string | undefined;
  /** The graph is shown, not the start screen. It stays until the user goes back to the start. */
  isOpen: boolean;
}

export const FIRST_VIEW: ViewState = { part: { filter: "" }, path: undefined, isOpen: false };

/**
 * What to show as long as the graph has not been opened, once the graph or the selected file has changed. A
 * file opens it with what is around that file, and a small repository opens it at once: then, and if it is
 * open already, there is nothing to say here.
 */
export function startView(
  graph: DependencyGraph,
  path: string | undefined,
  { isOpen }: ViewState,
): ViewState | undefined {
  if (isOpen || listIndexed(graph).length <= START_LIMIT) return undefined;
  if (path === undefined) return FIRST_VIEW;
  return { part: { filter: "", around: { path, hops: START_HOPS } }, path, isOpen: true };
}
