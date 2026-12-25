import { ImportCycleSchema, type ImportCycle } from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import { getDependencyGraph, type DependencyOptions } from "./dependencies.ts";

/**
 * Groups of files that import each other, directly or through other files. Type-only imports are
 * left out unless asked for: they are erased, so they cannot cause a cycle at runtime.
 */
export function findImportCycles(
  db: Database,
  { includeTypeOnly = false }: DependencyOptions = {},
): ImportCycle[] {
  const { nodes, edges } = getDependencyGraph(db, { includeTypeOnly });
  const targets = new Map<string, string[]>(nodes.map(({ path }) => [path, []]));
  for (const { from, to } of edges) targets.get(from)?.push(to);

  return stronglyConnectedComponents(targets)
    .filter(([first = "", ...others]) => others.length > 0 || targets.get(first)?.includes(first))
    .map((component) => ImportCycleSchema.parse({ files: component.toSorted() }))
    .toSorted((a, b) => compare(a.files[0], b.files[0]));
}

/**
 * Tarjan's algorithm. The call stack is explicit, so a long chain of imports cannot overflow it.
 * Every node and every edge is processed once.
 */
function stronglyConnectedComponents(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const components: string[][] = [];
  /** Order of discovery. */
  const indexes = new Map<string, number>();
  /** The earliest discovered node that is reachable and still on the component stack. */
  const lowLinks = new Map<string, number>();
  const componentStack: string[] = [];
  const onStack = new Set<string>();

  const lower = (node: string, value: number): void => {
    lowLinks.set(node, Math.min(lowLinks.get(node) ?? value, value));
  };
  const discover = (node: string): { node: string; nextEdge: number } => {
    lowLinks.set(node, indexes.size);
    indexes.set(node, indexes.size);
    componentStack.push(node);
    onStack.add(node);
    return { node, nextEdge: 0 };
  };

  for (const root of graph.keys()) {
    if (indexes.has(root)) continue;
    const calls = [discover(root)];
    for (let call = calls.at(-1); call; call = calls.at(-1)) {
      const { node } = call;
      const target = graph.get(node)?.[call.nextEdge++];
      if (target !== undefined) {
        const targetIndex = indexes.get(target);
        if (targetIndex === undefined) calls.push(discover(target));
        else if (onStack.has(target)) lower(node, targetIndex);
        continue;
      }

      calls.pop();
      const lowLink = lowLinks.get(node) ?? 0;
      const caller = calls.at(-1);
      if (caller) lower(caller.node, lowLink);
      if (lowLink !== indexes.get(node)) continue;

      // Nothing before this node is reachable from it: it closes a component.
      const component = componentStack.splice(componentStack.lastIndexOf(node));
      for (const member of component) onStack.delete(member);
      components.push(component);
    }
  }
  return components;
}

function compare(a = "", b = ""): number {
  return Number(a > b) - Number(a < b);
}
