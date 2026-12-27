import type { DependencyGraph, ImpactedFile, ImportCycle } from "@repo-intel/core/contracts";
import type { ElementDefinition } from "cytoscape";

/** Width of a character of the labels, and what a box needs around them. */
const CHARACTER_WIDTH = 6.7;
const BOX_PADDING = 16;
export const BOX_HEIGHT = 24;

/** Impact is told apart up to this distance; everything farther away looks the same. */
export const IMPACT_LEVELS = 4;

export interface GraphBox {
  path: string;
  label: string;
  width: number;
  isIndexed: boolean;
  isInCycle: boolean;
}

export interface GraphLine {
  from: string;
  to: string;
  isTypeOnly: boolean;
  isInCycle: boolean;
}

/** What is drawn: files as boxes, imports as lines. */
export interface Drawing {
  boxes: GraphBox[];
  lines: GraphLine[];
}

/** Which part of the graph is shown: what is around a file, and of that the paths with a text. */
export interface Part {
  filter: string;
  around?: Around | undefined;
}

/** What a file imports, and what imports it, over at most so many imports. */
export interface Around {
  path: string;
  hops: number;
}

export function selectPart(graph: DependencyGraph, { filter, around }: Part): DependencyGraph {
  return filterGraph(around ? selectAround(graph, around) : graph, filter);
}

/** The files whose path contains the text, ignoring case, and the imports between them. */
export function filterGraph(graph: DependencyGraph, text: string): DependencyGraph {
  const wanted = text.trim().replaceAll("\\", "/").toLowerCase();
  if (wanted === "") return graph;
  return pickFiles(graph, ({ path }) => path.toLowerCase().includes(wanted));
}

/**
 * Follows the imports of a file, and those that lead to it, but never turns around on the way: two files
 * that import the same helper have nothing to do with each other.
 */
export function selectAround(graph: DependencyGraph, { path, hops }: Around): DependencyGraph {
  const near = new Set([path]);
  const follow = (edges: Map<string, DependencyGraph["edges"]>, end: "from" | "to"): void => {
    const visited = new Set([path]);
    let last = [path];
    for (let hop = 0; hop < hops && last.length > 0; hop++) {
      const next = last.flatMap((file) => (edges.get(file) ?? []).map((edge) => edge[end]));
      last = [...new Set(next)].filter((file) => !visited.has(file));
      for (const file of last) visited.add(file);
    }
    for (const file of visited) near.add(file);
  };
  follow(
    Map.groupBy(graph.edges, ({ from }) => from),
    "to",
  );
  follow(
    Map.groupBy(graph.edges, ({ to }) => to),
    "from",
  );
  return pickFiles(graph, (file) => near.has(file.path));
}

function pickFiles(
  graph: DependencyGraph,
  isWanted: (file: DependencyGraph["nodes"][number]) => boolean,
): DependencyGraph {
  const nodes = graph.nodes.filter(isWanted);
  const paths = new Set(nodes.map(({ path }) => path));
  const edges = graph.edges.filter(({ from, to }) => paths.has(from) && paths.has(to));
  return { nodes, edges };
}

export function hasFile(graph: DependencyGraph, path: string): boolean {
  return graph.nodes.some((node) => node.path === path);
}

/** How much there is to draw, or how much can be drawn. */
export interface Size {
  files: number;
  /** One for each pair of files. */
  imports: number;
}

export function isWithin({ files, imports }: Size, limit: Size): boolean {
  return files <= limit.files && imports <= limit.imports;
}

export function sizeOf({ nodes, edges }: DependencyGraph): Size {
  return { files: nodes.length, imports: edges.length };
}

/**
 * What is drawn. If it is too much, files that are not indexed, such as declarations and JSON, make room for
 * the others: nothing is known of what they import. Even then it can be too much. `center` is a file that
 * stays in any case.
 */
export function fitGraph(
  graph: DependencyGraph,
  limit: Size,
  center?: string,
): { graph: DependencyGraph; leftOut: number } {
  if (isWithin(sizeOf(graph), limit)) return { graph, leftOut: 0 };
  const indexed = pickFiles(graph, ({ path, language }) => language !== null || path === center);
  return { graph: indexed, leftOut: graph.nodes.length - indexed.nodes.length };
}

/** For every file in a cycle, which one it is. A file is in one at most. */
export function indexCycles(cycles: readonly ImportCycle[]): Map<string, number> {
  return new Map(cycles.flatMap(({ files }, index) => files.map((path) => [path, index] as const)));
}

/**
 * The shortest ends of the paths that tell them apart: `math.ts`, but `ui/index.ts`. A path that is given
 * twice counts once, as nothing could tell it from itself.
 */
export function shortenPaths(paths: readonly string[]): Map<string, string> {
  const labels = new Map<string, string>();
  let ambiguous = [...new Set(paths)];
  for (let segments = 1; ambiguous.length > 0; segments++) {
    const groups = Map.groupBy(ambiguous, (path) => path.split("/").slice(-segments).join("/"));
    ambiguous = [];
    for (const [label, group] of groups) {
      const [first] = group;
      if (first !== undefined && group.length === 1) labels.set(first, label);
      else ambiguous.push(...group);
    }
  }
  return labels;
}

export function createDrawing(graph: DependencyGraph, cycles: readonly ImportCycle[]): Drawing {
  const labels = shortenPaths(graph.nodes.map(({ path }) => path));
  const cycleOf = indexCycles(cycles);
  return {
    boxes: graph.nodes.map(({ path, language }) => {
      const label = labels.get(path) ?? path;
      const width = Math.round(label.length * CHARACTER_WIDTH + BOX_PADDING);
      return { path, label, width, isIndexed: language !== null, isInCycle: cycleOf.has(path) };
    }),
    lines: graph.edges.map(({ from, to, isTypeOnly }) => {
      // Every import between two files of one component is a part of some cycle.
      const isInCycle = cycleOf.has(from) && cycleOf.get(from) === cycleOf.get(to);
      return { from, to, isTypeOnly, isInCycle };
    }),
  };
}

/** The id of a file in Cytoscape.js. The prefix keeps it apart from the ids of the lines. */
export function toNodeId(path: string): string {
  return `file:${path}`;
}

export function toElements({ boxes, lines }: Drawing): ElementDefinition[] {
  return [
    ...boxes.map(({ path, label, width, isIndexed, isInCycle }) => ({
      group: "nodes" as const,
      data: { id: toNodeId(path), path, label, width },
      classes: toClasses({ external: !isIndexed, cycle: isInCycle }),
    })),
    ...lines.map(({ from, to, isTypeOnly, isInCycle }, index) => ({
      group: "edges" as const,
      data: { id: `import:${index}`, source: toNodeId(from), target: toNodeId(to) },
      classes: toClasses({ "type-only": isTypeOnly, cycle: isInCycle }),
    })),
  ];
}

function toClasses(classes: Record<string, boolean>): string[] {
  return Object.keys(classes).filter((name) => classes[name]);
}

/** For every affected file, the class that shows how far away it is, by its path. */
export function toImpactClasses(impacted: readonly ImpactedFile[]): Map<string, string> {
  return new Map(
    impacted.map(({ path, depth }) => [path, `impact-${Math.min(depth, IMPACT_LEVELS)}`]),
  );
}

/** Every directory with files, with a slash at the end. */
export function listDirectories(graph: DependencyGraph): string[] {
  const directories = new Set<string>();
  for (const { path } of graph.nodes) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
      directories.add(path.slice(0, at + 1));
    }
  }
  return [...directories].toSorted();
}

/**
 * The part to show so that a file is drawn: the current one, if that is enough. Without a file it only
 * matters whether the one that the part is around is still there.
 */
export function partToShow(
  graph: DependencyGraph,
  path: string | undefined,
  current: Part,
  limit: Size,
): Part {
  const isGone = current.around && !hasFile(graph, current.around.path);
  const part = isGone ? { filter: current.filter } : current;
  if (path === undefined) return part;
  const isDrawn = (candidate: Part): boolean => {
    const { graph: drawn } = fitGraph(selectPart(graph, candidate), limit, candidate.around?.path);
    return isWithin(sizeOf(drawn), limit) && hasFile(drawn, path);
  };
  if (isDrawn(part)) return part;
  if (part.around) return { filter: "", around: { path, hops: part.around.hops } };
  const filters = ["", splitPath(path).directory, path];
  return { filter: filters.find((filter) => isDrawn({ filter })) ?? path };
}

/**
 * The part to show after the graph or the selected file has changed. What is around a file stays until
 * another file is opened: a selected file that is merely not in it any more does not move the picture.
 */
export function followFile(
  graph: DependencyGraph,
  path: string | undefined,
  last: string | undefined,
  current: Part,
  limit: Size,
): Part {
  const part = partToShow(graph, undefined, current, limit);
  return part.around && path === last ? part : partToShow(graph, path, part, limit);
}

export interface SplitPath {
  directory: string;
  name: string;
}

export function splitPath(path: string): SplitPath {
  const at = path.lastIndexOf("/") + 1;
  return { directory: path.slice(0, at), name: path.slice(at) };
}
