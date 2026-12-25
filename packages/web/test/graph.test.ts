import assert from "node:assert/strict";
import { test } from "node:test";

import type { DependencyGraph } from "@repo-intel/core/contracts";
import cytoscape from "cytoscape";
import * as elk from "elkjs/lib/elk.bundled.js";

import {
  createDrawing,
  filterGraph,
  filterToShow,
  listDirectories,
  shortenPaths,
  splitPath,
  toElements,
  toImpactClasses,
  toNodeId,
} from "../src/lib/graph.ts";
import {
  countForceSteps,
  DRAW_LIMIT,
  FORCE_LIMIT,
  planLayout,
  TIDY_LIMIT,
  toElkGraph,
  toPositions,
} from "../src/lib/layout.ts";

const file = (path: string, language: "typescript" | null = "typescript") => ({ path, language });
const edge = (from: string, to: string, isTypeOnly = false) => ({
  from,
  to,
  kinds: ["static" as const],
  isTypeOnly,
});

const GRAPH: DependencyGraph = {
  nodes: [
    file("data.json", null),
    file("src/a.ts"),
    file("src/b.ts"),
    file("src/index.ts"),
    file("src/ui/index.ts"),
  ],
  edges: [
    edge("src/a.ts", "src/b.ts"),
    edge("src/b.ts", "src/a.ts"),
    edge("src/index.ts", "src/a.ts"),
    edge("src/index.ts", "src/ui/index.ts", true),
    edge("src/ui/index.ts", "data.json"),
  ],
};
const CYCLES = [{ files: ["src/a.ts", "src/b.ts"] }];

test("a filter keeps the files that match and only the imports between them", () => {
  assert.equal(filterGraph(GRAPH, "  "), GRAPH);
  const { nodes, edges } = filterGraph(GRAPH, "SRC\\ui/");
  assert.deepEqual(
    nodes.map(({ path }) => path),
    ["src/ui/index.ts"],
  );
  assert.deepEqual(edges, []);
  assert.equal(filterGraph(GRAPH, "src/").edges.length, 4);
  assert.deepEqual(filterGraph(GRAPH, "nothing"), { nodes: [], edges: [] });
});

test("labels are as short as they can be without being the same", () => {
  const paths = ["a.ts", "x/a.ts", "x/y/index.ts", "z/y/index.ts", "src/only.ts"];
  assert.deepEqual(Object.fromEntries(shortenPaths(paths)), {
    "a.ts": "a.ts",
    "x/a.ts": "x/a.ts",
    "x/y/index.ts": "x/y/index.ts",
    "z/y/index.ts": "z/y/index.ts",
    "src/only.ts": "only.ts",
  });
  // This must end, too.
  const repeated = ["x/a.ts", "x/a.ts", "y/a.ts", "b.ts", "b.ts"];
  assert.deepEqual(Object.fromEntries(shortenPaths(repeated)), {
    "x/a.ts": "x/a.ts",
    "y/a.ts": "y/a.ts",
    "b.ts": "b.ts",
  });
});

test("marks cycles, type-only imports and files that are not indexed", () => {
  const elements = toElements(createDrawing(GRAPH, CYCLES));
  const classesOf = (id: string) => elements.find(({ data }) => data.id === id)?.classes;
  assert.deepEqual(classesOf(toNodeId("src/a.ts")), ["cycle"]);
  assert.deepEqual(classesOf(toNodeId("data.json")), ["external"]);
  assert.deepEqual(classesOf(toNodeId("src/index.ts")), []);
  const lines = elements.filter(({ group }) => group === "edges");
  assert.deepEqual(
    lines.map(({ classes }) => classes),
    [["cycle"], ["cycle"], [], ["type-only"], []],
  );
  // An import from one cycle to another is in neither.
  const others = [{ files: ["src/a.ts"] }, { files: ["src/b.ts"] }];
  assert.ok(createDrawing(GRAPH, others).lines.every(({ isInCycle }) => !isInCycle));
});

test("Cytoscape.js takes the elements, also for paths with special characters", () => {
  const strange = `src/"quote" #id .class [x] 'y'\n<img src=x>.ts`;
  const graph = { nodes: [file(strange), file("import:0")], edges: [edge(strange, "import:0")] };
  const cy = cytoscape({ headless: true, elements: toElements(createDrawing(graph, [])) });
  assert.equal(cy.getElementById(toNodeId(strange)).data("path"), strange);
  assert.equal(cy.edges().length, 1);
  cy.destroy();
});

test("impact has a class for each distance up to the last one", () => {
  const impacted = [1, 2, 3, 4, 5, 90].map((depth) => ({ path: `d${depth}.ts`, depth }));
  assert.deepEqual(
    [...toImpactClasses(impacted).values()],
    ["impact-1", "impact-2", "impact-3", "impact-4", "impact-4", "impact-4"],
  );
});

test("a file can be shown whatever the filter is", () => {
  assert.equal(filterToShow(GRAPH, "src/a.ts", "src/", 10), "src/", "it is there already");
  assert.equal(filterToShow(GRAPH, "data.json", "src/", 10), "", "everything fits");
  assert.equal(filterToShow(GRAPH, "src/ui/index.ts", "a.ts", 3), "src/ui/", "too many for all");
  assert.equal(filterToShow(GRAPH, "data.json", "src/", 3), "data.json");
  assert.deepEqual(listDirectories(GRAPH), ["src/", "src/ui/"]);
  assert.deepEqual(splitPath("src/ui/index.ts"), { directory: "src/ui/", name: "index.ts" });
  assert.deepEqual(splitPath("index.ts"), { directory: "", name: "index.ts" });
});

test("the layout depends on the number of files, and says so", () => {
  assert.deepEqual(planLayout(TIDY_LIMIT, "layered"), { kind: "layered", isQuick: false });
  const quick = planLayout(TIDY_LIMIT + 1, "layered");
  assert.ok(quick.kind === "layered" && quick.isQuick && quick.notice);
  assert.match(planLayout(DRAW_LIMIT + 1, "layered").notice ?? "", /^2001 files are too many/);
  assert.equal(planLayout(DRAW_LIMIT + 1, "force").kind, "none");

  assert.deepEqual(planLayout(FORCE_LIMIT, "force"), { kind: "force" });
  const tooSlow = planLayout(FORCE_LIMIT + 1, "force");
  assert.ok(tooSlow.kind === "layered" && /only for up to 300/.test(tooSlow.notice ?? ""));
  assert.deepEqual([0, 26, 100, 300, 900].map(countForceSteps), [50, 50, 18, 2, 1]);
});

test("ELK finds a place for every file, neatly and quickly", async () => {
  const drawing = createDrawing(GRAPH, CYCLES);
  for (const isQuick of [false, true]) {
    // oxlint-disable-next-line no-await-in-loop -- Two short runs.
    const result = await new elk.default.default().layout(toElkGraph(drawing, isQuick));
    const positions = toPositions(result);
    assert.deepEqual(new Set(positions.keys()), new Set(GRAPH.nodes.map(({ path }) => path)));
    const at = (path: string) => positions.get(path) ?? { x: Number.NaN, y: Number.NaN };
    assert.ok(at("src/index.ts").x < at("src/ui/index.ts").x, "imports lead to the right");
    assert.equal(new Set([...positions.values()].map(({ x, y }) => `${x},${y}`)).size, 5);
  }
  assert.equal(
    toPositions(await new elk.default.default().layout(toElkGraph({ boxes: [], lines: [] }, false)))
      .size,
    0,
  );
});
