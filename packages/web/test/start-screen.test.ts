import assert from "node:assert/strict";
import { test } from "node:test";

import type { DependencyGraph } from "@repo-intel/core/contracts";

import { filterGraph, fitGraph, sizeOf } from "../src/lib/graph.ts";
import { DRAW_LIMIT, planLayout } from "../src/lib/layout.ts";
import {
  createStartScreen,
  findIsolated,
  FIRST_VIEW,
  isSideFile,
  START_HOPS,
  START_LIMIT,
  startView,
} from "../src/lib/start-screen.ts";

/** `"a>b"` for an import. Files ending in `.json` are not indexed. */
function graphOf(paths: readonly string[], imports: readonly string[] = []): DependencyGraph {
  return {
    nodes: paths.map((path) => ({ path, language: path.endsWith(".json") ? null : "typescript" })),
    edges: imports.map((text) => {
      const [from = "", to = ""] = text.split(">");
      return { from, to, kinds: ["static"], isTypeOnly: false };
    }),
  };
}
const many = (count: number, prefix = "src/f", suffix = ".ts") =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}${suffix}`);
const textOf = ({ rows }: { rows: { path: string; count: number }[] }) =>
  rows.map(({ path, count }) => `${path} ${count}`);

test("only more than 100 indexed files start with the start screen", () => {
  assert.equal(START_LIMIT, 100);
  const small = graphOf([...many(100), ...many(50, "data/d", ".json")]);
  assert.equal(startView(small, undefined, FIRST_VIEW), undefined, "50 are not indexed");
  const large = graphOf(many(101));
  assert.equal(startView(large, undefined, FIRST_VIEW), FIRST_VIEW);
  assert.equal(startView(graphOf([]), undefined, FIRST_VIEW), undefined);
});

test("a graph that is open stays open, and a file opens it with what is around", () => {
  const large = graphOf(many(101));
  assert.equal(startView(large, undefined, { ...FIRST_VIEW, isOpen: true }), undefined);
  assert.deepEqual(startView(large, "src/f1.ts", FIRST_VIEW), {
    part: { filter: "", around: { path: "src/f1.ts", hops: START_HOPS } },
    path: "src/f1.ts",
    isOpen: true,
  });
});

test("tests, scripts and configurations are told by whole names", () => {
  const side = [
    "src/__tests__/a.ts",
    "test/a.ts",
    "packages/core/Tests/a.ts",
    "scripts/build.ts",
    "E2E/page.ts",
    "src/a.test.ts",
    "src/a.spec.tsx",
    "src/a.d.ts",
    "src/a.d.mts",
    "src/a.d.cts",
    "vite.config.ts",
    "app/jest.config.base.js",
  ];
  const others = [
    "src/config.ts",
    "src/testing.ts",
    "src/test.ts",
    "latest/a.ts",
    "contest/a.ts",
    "src/scripts.ts",
    "src/a.d.tsx",
    "src/config/a.ts",
  ];
  assert.deepEqual([...side, ...others].filter(isSideFile), side);
});

test("files that nothing imports are candidates, those that import most first", () => {
  const graph = graphOf(
    ["b.ts", "a.ts", "main.ts", "self.ts", "lib.ts", "x.json", "y.json", "vite.config.ts"],
    ["main.ts>lib.ts", "main.ts>x.json", "self.ts>self.ts", "vite.config.ts>lib.ts"],
  );
  const { unimported } = createStartScreen(graph);
  assert.deepEqual(textOf(unimported), ["main.ts 2", "a.ts 0", "b.ts 0", "self.ts 0"]);
  assert.equal(unimported.total, 4);

  const { unimported: long } = createStartScreen(graphOf(many(25)));
  assert.deepEqual([long.rows.length, long.total], [10, 25]);
});

test("the most used files are indexed ones that something imports", () => {
  const graph = graphOf(
    ["a.ts", "b.ts", "c.ts", "d.ts", "x.json"],
    ["a.ts>c.ts", "b.ts>c.ts", "a.ts>d.ts", "a.ts>b.ts", "a.ts>x.json", "b.ts>x.json"],
  );
  assert.deepEqual(textOf(createStartScreen(graph).mostUsed), ["c.ts 2", "b.ts 1", "d.ts 1"]);
});

test("a directory with nearly everything in it makes way for those inside", () => {
  const foldersOf = (...paths: string[]) => textOf(createStartScreen(graphOf(paths)).folders);
  assert.deepEqual(
    foldersOf(...many(3), ...many(3, "lib/f"), ...many(4, "app/f"), "root.ts", "a/x.json"),
    ["app/ 4", "lib/ 3", "src/ 3"],
  );
  // Exactly 80 %, and the others stay in the list.
  assert.deepEqual(
    foldersOf(
      ...many(3, "packages/core/f"),
      ...many(1, "packages/core-utils/f"),
      ...many(4, "packages/web/f"),
      ...many(2, "tools/f"),
    ),
    ["packages/web/ 4", "packages/core/ 3", "tools/ 2", "packages/core-utils/ 1"],
  );
  assert.deepEqual(foldersOf(...many(7, "packages/a/f"), ...many(3, "tools/f")), [
    "packages/ 7",
    "tools/ 3",
  ]);
  // As deep as it takes.
  assert.deepEqual(foldersOf(...many(5, "packages/one/src/a/f"), ...many(5, "packages/one/b/f")), [
    "packages/one/b/ 5",
    "packages/one/src/ 5",
  ]);
  // One small directory next to many files would hide them.
  assert.deepEqual(foldersOf(...many(9), "src/ui/a.ts"), ["src/ 10"]);
  assert.deepEqual(foldersOf("a.ts", "b.ts"), []);
  assert.deepEqual(foldersOf(), []);
  const wide = createStartScreen(graphOf(many(12, "d", "/a.ts"))).folders;
  assert.deepEqual([wide.rows.length, wide.total], [10, 12]);
});

test("the slash at the end keeps a directory apart from one that starts the same", () => {
  const graph = graphOf(["packages/core/a.ts", "packages/core-utils/a.ts"]);
  assert.deepEqual(sizeOf(filterGraph(graph, "packages/core/")), { files: 1, imports: 0 });
});

test("files without any import are counted, but not those that are not indexed", () => {
  const graph = graphOf(["a.ts", "b.ts", "c.ts", "d.ts", "x.json"], ["a.ts>b.ts", "d.ts>d.ts"]);
  assert.deepEqual([...findIsolated(graph)], ["c.ts"]);
});

const planOf = (graph: DependencyGraph) => {
  const { graph: drawn, leftOut } = fitGraph(graph, DRAW_LIMIT);
  return planLayout(sizeOf(drawn), leftOut, "layered");
};

test("the full graph can be shown up to the limit of the drawing", () => {
  assert.deepEqual(DRAW_LIMIT, { files: 2000, imports: 4000 });
  assert.equal(planOf(graphOf(many(2000))).kind, "layered");
  assert.equal(planOf(graphOf([...many(2000), "x.json"])).kind, "layered");
  assert.match(planOf(graphOf(many(2001))).notice ?? "", /^2001 files with 0 imports are too many/);
  const crowded = graphOf(many(2000), Array<string>(4001).fill("src/f0.ts>src/f1.ts"));
  assert.match(planOf(crowded).notice ?? "", /^2000 files with 4001 imports are too many/);
});
