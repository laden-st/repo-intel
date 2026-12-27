import assert from "node:assert/strict";
import { test } from "node:test";

import type { DependencyGraph } from "@repo-intel/core/contracts";
import cytoscape from "cytoscape";
import * as elk from "elkjs/lib/elk.bundled.js";

import {
  createDrawing,
  filterGraph,
  fitGraph,
  followFile,
  listDirectories,
  partToShow,
  selectAround,
  selectPart,
  shortenPaths,
  sizeOf,
  splitPath,
  toElements,
  toImpactClasses,
  toNodeId,
} from "../src/lib/graph.ts";
import type { Size } from "../src/lib/graph.ts";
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

/** `"a>b"` for an import. Files ending in `.json` are not indexed. */
function graphOf(...imports: string[]): DependencyGraph {
  const edges = imports.map((text) => edge(...(text.split(">") as [string, string])));
  const paths = new Set(edges.flatMap(({ from, to }) => [from, to]));
  const nodes = [...paths].map((path) => file(path, path.endsWith(".json") ? null : "typescript"));
  return { nodes, edges };
}
const pathsOf = ({ nodes }: DependencyGraph) => nodes.map(({ path }) => path).toSorted();

test("what is around a file is found in both directions, without turning around", () => {
  const graph = graphOf(
    "app>page",
    "page>x",
    "x>util",
    "util>deep",
    "deep>deeper",
    "x>data.json",
    // They share something with `x`, and nothing more.
    "other>util",
    "page>sibling",
    "app>util",
  );
  const around = (path: string, hops: number) => pathsOf(selectAround(graph, { path, hops }));
  assert.deepEqual(around("x", 1), ["data.json", "page", "util", "x"]);
  assert.deepEqual(around("x", 2), ["app", "data.json", "deep", "page", "util", "x"]);
  assert.deepEqual(around("x", 9), ["app", "data.json", "deep", "deeper", "page", "util", "x"]);
  assert.deepEqual(around("data.json", 1), ["data.json", "x"]);
  // All imports between them are there, not only those that led to them.
  const { edges } = selectAround(graph, { path: "x", hops: 2 });
  assert.ok(edges.some(({ from, to }) => from === "app" && to === "util"));
  assert.equal(edges.length, 6);

  const loop = graphOf("a>b", "b>c", "c>a", "c>c", "d>a");
  assert.deepEqual(pathsOf(selectAround(loop, { path: "a", hops: 1 })), ["a", "b", "c", "d"]);
  assert.deepEqual(pathsOf(selectAround(loop, { path: "d", hops: 9 })), ["a", "b", "c", "d"]);

  // The filter applies to what is around.
  const part = { filter: "DATA", around: { path: "x", hops: 1 } };
  assert.deepEqual(pathsOf(selectPart(graph, part)), ["data.json"]);
  assert.equal(selectPart(graph, { filter: "" }), graph);
});

test("files that are not indexed make room for the others, but only if there is too much", () => {
  const graph = graphOf("a>b", "a>c.json", "b>c.json", "b>d.json");
  assert.deepEqual(sizeOf(graph), { files: 4, imports: 4 });
  assert.equal(fitGraph(graph, { files: 4, imports: 4 }).graph, graph);
  for (const limit of [
    { files: 3, imports: 4 },
    { files: 4, imports: 3 },
    { files: 1, imports: 0 },
  ]) {
    const { graph: rest, leftOut } = fitGraph(graph, limit);
    assert.deepEqual(
      [pathsOf(rest), sizeOf(rest), leftOut],
      [["a", "b"], { files: 2, imports: 1 }, 2],
    );
  }
});

test("the file that the graph is around is never left out", () => {
  const graph = graphOf("a>c.json", "b>c.json", "a>b", "b>d.json");
  const part = { filter: "", around: { path: "c.json", hops: 1 } };
  const limit = { files: 3, imports: 3 };
  const { graph: drawn, leftOut } = fitGraph(graph, limit, "c.json");
  assert.deepEqual([pathsOf(drawn), leftOut], [["a", "b", "c.json"], 1]);
  assert.equal(partToShow(graph, "c.json", part, limit), part);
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
  const filterToShow = (path: string, filter: string, files: number, imports = 10) => {
    const part = partToShow(GRAPH, path, { filter }, { files, imports });
    assert.equal(part.around, undefined);
    return part.filter;
  };
  assert.equal(filterToShow("src/a.ts", "src/", 10), "src/", "it is there already");
  assert.equal(filterToShow("data.json", "src/", 10), "", "everything fits");
  assert.equal(filterToShow("src/ui/index.ts", "a.ts", 3), "src/ui/", "too many for all");
  assert.equal(filterToShow("src/ui/index.ts", "a.ts", 10, 3), "src/ui/", "too many imports");
  assert.equal(filterToShow("data.json", "src/", 3), "data.json");
  assert.equal(filterToShow("data.json", "", 4), "data.json", "it would be left out");
  assert.equal(filterToShow("src/a.ts", "", 4), "", "without data.json there is room");
  assert.equal(filterToShow("src/a.ts", "x", 2), "src/a.ts", "too many in the directory");
  assert.deepEqual(listDirectories(GRAPH), ["src/", "src/ui/"]);
  assert.deepEqual(splitPath("src/ui/index.ts"), { directory: "src/ui/", name: "index.ts" });
  assert.deepEqual(splitPath("index.ts"), { directory: "", name: "index.ts" });
});

test("what is around a file stays, and goes on to a file that is not in it", () => {
  const limit = { files: 10, imports: 10 };
  const part = { filter: "", around: { path: "src/a.ts", hops: 1 } };
  assert.equal(partToShow(GRAPH, "src/b.ts", part, limit), part);
  assert.equal(partToShow(GRAPH, undefined, part, limit), part);
  assert.deepEqual(partToShow(GRAPH, "data.json", { ...part, filter: "src" }, limit), {
    filter: "",
    around: { path: "data.json", hops: 1 },
  });
  // After a reindex it can be gone.
  const gone = { filter: "src", around: { path: "src/gone.ts", hops: 1 } };
  assert.deepEqual(partToShow(GRAPH, undefined, gone, limit), { filter: "src" });
  assert.deepEqual(partToShow(GRAPH, "src/a.ts", gone, limit), { filter: "src" });

  // Only opening a file moves it, not an import that is gone.
  const follow = (path: string | undefined, last: string | undefined, current = part) =>
    followFile(GRAPH, path, last, current, limit);
  assert.equal(follow("data.json", "data.json"), part);
  assert.equal(follow("data.json", "src/a.ts").around?.path, "data.json");
  assert.equal(follow(undefined, "src/a.ts"), part);
  assert.deepEqual(follow("data.json", "data.json", gone), { filter: "" }, "there is no other way");
});

const more = (size: Size, files: number, imports: number): Size => ({
  files: size.files + files,
  imports: size.imports + imports,
});

test("the layout depends on the number of files and of imports, and says so", () => {
  assert.deepEqual(planLayout(TIDY_LIMIT, 0, "layered"), { kind: "layered", isQuick: false });
  for (const size of [more(TIDY_LIMIT, 1, 0), more(TIDY_LIMIT, 0, 1), DRAW_LIMIT]) {
    const quick = planLayout(size, 0, "layered");
    assert.ok(quick.kind === "layered" && quick.isQuick, JSON.stringify(size));
    assert.match(quick.notice ?? "", /imports: arranged quickly/);
  }
  for (const size of [more(DRAW_LIMIT, 1, 0), more(DRAW_LIMIT, 0, 1)]) {
    for (const choice of ["layered", "force"] as const) {
      assert.equal(planLayout(size, 0, choice).kind, "none", JSON.stringify(size));
    }
  }
  const none = planLayout({ files: 2001, imports: 1 }, 7, "layered").notice ?? "";
  assert.match(
    none,
    /^2001 files with 1 import, not counting 7 that are not indexed, are too many/,
  );

  assert.deepEqual(planLayout({ files: FORCE_LIMIT, imports: DRAW_LIMIT.imports }, 0, "force"), {
    kind: "force",
  });
  const tooSlow = planLayout({ files: FORCE_LIMIT + 1, imports: 0 }, 0, "force");
  assert.ok(tooSlow.kind === "layered" && /only for up to 300/.test(tooSlow.notice ?? ""));

  // Files that were left out are always mentioned.
  for (const choice of ["layered", "force"] as const) {
    assert.match(planLayout(TIDY_LIMIT, 1, choice).notice ?? "", /^1 file that is not indexed/);
    assert.match(planLayout(DRAW_LIMIT, 2, choice).notice ?? "", /^2 files that are not indexed/);
  }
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
