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

/** The files whose path contains the text, ignoring case, and the imports between them. */
export function filterGraph(graph: DependencyGraph, text: string): DependencyGraph {
  const wanted = text.trim().replaceAll("\\", "/").toLowerCase();
  if (wanted === "") return graph;
  const nodes = graph.nodes.filter(({ path }) => path.toLowerCase().includes(wanted));
  const paths = new Set(nodes.map(({ path }) => path));
  const edges = graph.edges.filter(({ from, to }) => paths.has(from) && paths.has(to));
  return { nodes, edges };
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

/** The filter to use so that a file is drawn: the current one, if that is enough. */
export function filterToShow(
  graph: DependencyGraph,
  path: string,
  current: string,
  maxFiles: number,
): string {
  const { nodes } = filterGraph(graph, current);
  if (nodes.length <= maxFiles && nodes.some((node) => node.path === path)) return current;
  if (graph.nodes.length <= maxFiles) return "";
  const directory = path.slice(0, path.lastIndexOf("/") + 1);
  return directory || path;
}

export interface SplitPath {
  directory: string;
  name: string;
}

export function splitPath(path: string): SplitPath {
  const at = path.lastIndexOf("/") + 1;
  return { directory: path.slice(0, at), name: path.slice(at) };
}
