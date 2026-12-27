import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import * as z from "zod";

import {
  CodeSymbolSchema,
  DependencyGraphSchema,
  ExportResolutionSchema,
  FileDependencySchema,
  FileDependentSchema,
  findImportCycles,
  findSymbols,
  getDependencyGraph,
  getFileDependencies,
  getFileDependents,
  getImpactRadius,
  ImpactedFileSchema,
  ImportCycleSchema,
  openDatabase,
  resolveExportChain,
  type Database,
} from "../src/index.ts";
import {
  copyFixture,
  createRepo,
  indexRepo,
  letFilesSettle,
  onCleanup,
  writeRepoFile,
} from "./helpers.ts";

const indexFixture = (t: TestContext): Database => indexRepo(t, copyFixture(t)).db;
const indexFiles = (t: TestContext, files: Record<string, string>): Database =>
  indexRepo(t, createRepo(t, files)).db;

/** `path#name` of the target, or the status when there is none. */
function follow(db: Database, path: string, name: string): string {
  const result = ExportResolutionSchema.parse(resolveExportChain(db, path, name));
  if (result.status === "external") return `external ${result.specifier}`;
  if (result.status !== "resolved") return result.status;
  return `${result.target.path}#${result.target.exportName}`;
}

test("a repeated scan with the real indexer parses nothing and keeps every row", (t) => {
  const repo = copyFixture(t);
  letFilesSettle(t);
  const { db, scan } = indexRepo(t, repo);
  const dump = () =>
    ["symbols", "imports", "exports"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const before = dump();

  const { parsed, hashed, warnings, parseErrors } = scan();
  assert.deepEqual(
    { parsed, hashed, warnings, parseErrors },
    {
      parsed: 0,
      hashed: 0,
      warnings: [],
      parseErrors: [],
    },
  );
  assert.deepEqual(dump(), before);
});

test("an edit replaces the rows of the file, and deleting it removes them", (t) => {
  const repo = createRepo(t, { "a.ts": "export const one = 1;\nexport const two = 2;\n" });
  const { db, scan } = indexRepo(t, repo);
  writeRepoFile(repo, "a.ts", "export const three = 3;\n");
  scan();
  const names = db
    .prepare("SELECT name FROM symbols")
    .all()
    .map((row) => row["name"]);
  assert.deepEqual(names, ["three"]);

  writeRepoFile(repo, "a.ts", "export const = ;\n");
  assert.equal(scan().parseErrors.length, 1);
  assert.deepEqual(findSymbols(db, "three"), [], "lines of the old version would be wrong");
});

test("lists the dependencies of a file, resolved or not", (t) => {
  const db = indexFixture(t);
  const summarize = (path: string, options = {}) =>
    z
      .array(FileDependencySchema)
      .parse(getFileDependencies(db, path, options))
      .map((entry) => [entry.specifier, entry.resolution, entry.path]);

  assert.deepEqual(summarize("src/features/user-service.ts"), [
    ["@app/types", "resolved", "src/types.ts"],
    ["@app/types", "resolved", "src/types.ts"],
    ["@utils", "resolved", "src/utils/index.ts"],
  ]);
  assert.deepEqual(summarize("src/features/user-service.ts", { includeTypeOnly: false }), [
    ["@utils", "resolved", "src/utils/index.ts"],
  ]);
  assert.deepEqual(summarize("src/features/packages.ts"), [
    ["node:path", "builtin", null],
    ["zod", "external", null],
  ]);
  assert.deepEqual(summarize("src/features/lazy.ts"), [
    ["./heavy", "resolved", "src/features/heavy.ts"],
    ["`./locales/${lang}.ts`", "unresolved", null],
  ]);
  assert.deepEqual(summarize("src/types.ts"), []);
});

test("lists the dependents of a file", (t) => {
  const db = indexFixture(t);
  const importers = (path: string, options = {}) =>
    z
      .array(FileDependentSchema)
      .parse(getFileDependents(db, path, options))
      .map((entry) => entry.path);

  assert.deepEqual(
    new Set(importers("src/types.ts")),
    new Set([
      "src/features/user-service.ts",
      "src/index.ts",
      "src/public-types.ts",
      "src/ui/Button.tsx",
    ]),
  );
  assert.deepEqual(importers("src/types.ts", { includeTypeOnly: false }), []);
  assert.deepEqual(importers("src/index.ts"), []);
});

test("a path that is not in the index is an error, not an empty answer", (t) => {
  const db = indexFiles(t, { "a.ts": 'import "./data.json";\n', "data.json": "{}" });
  for (const query of [
    () => getFileDependencies(db, "missing.ts"),
    () => getFileDependencies(db, "data.json"),
    () => getFileDependents(db, "missing.ts"),
    () => getImpactRadius(db, "missing.ts"),
    () => resolveExportChain(db, "missing.ts", "x"),
  ]) {
    assert.throws(query, { name: "PathError", code: "NOT_INDEXED" });
  }
  assert.equal(getFileDependents(db, "data.json")[0]?.path, "a.ts");
  assert.deepEqual(getImpactRadius(db, "data.json"), [{ path: "a.ts", depth: 1 }]);
});

test("builds the dependency graph with one edge per pair of files", (t) => {
  const db = indexFiles(t, {
    "a.ts":
      'import { b } from "./b";\nimport type { B } from "./b";\nimport("./b");\nimport "./d.json";\n',
    "b.ts": 'import type { a } from "./a";\n',
    "d.json": "{}",
  });
  assert.deepEqual(DependencyGraphSchema.parse(getDependencyGraph(db)), {
    nodes: [
      { path: "a.ts", language: "typescript" },
      { path: "b.ts", language: "typescript" },
      { path: "d.json", language: null },
    ],
    edges: [
      { from: "a.ts", to: "b.ts", kinds: ["dynamic", "static"], isTypeOnly: false },
      { from: "a.ts", to: "d.json", kinds: ["static"], isTypeOnly: false },
      { from: "b.ts", to: "a.ts", kinds: ["static"], isTypeOnly: true },
    ],
  });
  const { edges } = getDependencyGraph(db, { includeTypeOnly: false });
  assert.deepEqual(
    edges.map(({ from }) => from),
    ["a.ts", "a.ts"],
  );
});

test("finds the cycle of the fixture", (t) => {
  const cycles = z.array(ImportCycleSchema).parse(findImportCycles(indexFixture(t)));
  assert.deepEqual(cycles, [{ files: ["src/cycle/a.ts", "src/cycle/b.ts"] }]);
});

test("finds separate, nested and self-importing cycles in a stable order", (t) => {
  const db = indexFiles(t, {
    "self.ts": 'import "./self";\n',
    "x.ts": 'import "./y";\n',
    "y.ts": 'import "./z";\nimport "./x";\n',
    "z.ts": 'import "./x";\nimport "./b";\n',
    "a.ts": 'import "./b";\n',
    "b.ts": 'import "./a";\nimport "./leaf";\n',
    "leaf.ts": "export {};\n",
    "types1.ts": 'import type { T } from "./types2";\n',
    "types2.ts": 'import type { T } from "./types1";\n',
  });
  const expected = [
    { files: ["a.ts", "b.ts"] },
    { files: ["self.ts"] },
    { files: ["x.ts", "y.ts", "z.ts"] },
  ];
  assert.deepEqual(findImportCycles(db), expected);
  assert.deepEqual(findImportCycles(db, { includeTypeOnly: true }), [
    ...expected.slice(0, 2),
    { files: ["types1.ts", "types2.ts"] },
    ...expected.slice(2),
  ]);
});

test("a cycle through 20,000 files does not overflow the stack", (t) => {
  const { db } = openDatabase(":memory:", { vectorExtension: false });
  onCleanup(t, () => db.close());
  const size = 20_000;
  db.exec(`
    WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${size})
    INSERT INTO files SELECT i + 1, 'f' || i || '.ts', 'typescript', 1, 1, 1, 1, '', 1, '', NULL FROM n;
    INSERT INTO imports
    SELECT NULL, id, '', 'static', 0, 0, 'f' || (id % ${size}) || '.ts', 'resolved', '[]', 1, 1 FROM files;
  `);
  const [cycle, ...others] = findImportCycles(db);
  assert.equal(cycle?.files.length, size);
  assert.deepEqual(others, []);
  assert.equal(getImpactRadius(db, "f0.ts").at(-1)?.depth, size - 1);
});

test("measures the impact radius by the shortest path", (t) => {
  const db = indexFixture(t);
  const radius = z.array(ImpactedFileSchema).parse(getImpactRadius(db, "src/utils/math.ts"));
  assert.deepEqual(radius, [
    { path: "src/features/esm-style.ts", depth: 1 },
    { path: "src/utils/index.ts", depth: 1 },
    { path: "src/features/user-service.ts", depth: 2 },
    { path: "src/index.ts", depth: 2 },
  ]);
  assert.deepEqual(getImpactRadius(db, "src/utils/math.ts", 1), radius.slice(0, 2));
  assert.deepEqual(getImpactRadius(db, "src/cycle/b.ts"), [
    { path: "src/cycle/a.ts", depth: 1 },
    { path: "src/index.ts", depth: 2 },
  ]);
  assert.deepEqual(getImpactRadius(db, "src/index.ts"), []);
  for (const depth of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => getImpactRadius(db, "src/index.ts", depth), RangeError);
  }
});

test("follows the exports of the fixture through its barrels", (t) => {
  const db = indexFixture(t);
  assert.equal(follow(db, "src/index.ts", "add"), "src/utils/math.ts#add");
  assert.equal(follow(db, "src/index.ts", "sum"), "src/utils/math.ts#add");
  assert.equal(follow(db, "src/index.ts", "strings"), "src/utils/strings.ts#*");
  assert.equal(follow(db, "src/index.ts", "capitalizeDefault"), "src/utils/strings.ts#default");
  assert.equal(follow(db, "src/index.ts", "User"), "src/types.ts#User");
  assert.equal(follow(db, "src/index.ts", "nothing"), "not-found");
  assert.equal(follow(db, "src/index.ts", "default"), "not-found");
  assert.equal(follow(db, "src/public-types.ts", "AccountId"), "src/types.ts#UserId");

  const sum = resolveExportChain(db, "src/index.ts", "sum");
  assert.ok(sum.status === "resolved");
  assert.deepEqual(sum.steps, [
    { path: "src/index.ts", exportName: "*", line: 2, endLine: 2 },
    { path: "src/utils/index.ts", exportName: "sum", line: 4, endLine: 4 },
    { path: "src/utils/math.ts", exportName: "add", line: 1, endLine: 3 },
  ]);
  assert.deepEqual(
    [sum.symbol?.name, sum.symbol?.kind, sum.isTypeOnly],
    ["add", "function", false],
  );

  const byDefault = resolveExportChain(db, "src/index.ts", "capitalizeDefault");
  assert.ok(byDefault.status === "resolved");
  assert.equal(byDefault.symbol?.name, "capitalize");
  const user = resolveExportChain(db, "src/public-types.ts", "User");
  assert.ok(user.status === "resolved");
  assert.deepEqual([user.symbol?.kind, user.isTypeOnly], ["interface", true]);
});

test("export chains follow the rules of the module system", (t) => {
  const db = indexFiles(t, {
    "barrel.ts": `
      export * from "./left";
      export * from "./right";
      export * from "zod";
      export { z } from "zod";
      export { default as config } from "./config.json";
      export { gone } from "./missing";
      export const own = 1;
    `,
    "left.ts": 'export * from "./shared";\nexport const clash = 1;\nexport const own = 2;\n',
    "right.ts": 'export * from "./shared";\nexport const clash = 2;\nexport default 1;\n',
    "shared.ts": 'import { deep } from "./deep";\nexport { deep };\nexport const both = 1;\n',
    "deep.ts": "export const deep = 1;\n",
    "config.json": "{}",
    "loop1.ts": 'export * from "./loop2";\nexport { a } from "./loop2";\n',
    "loop2.ts": 'export * from "./loop1";\nexport { a } from "./loop1";\n',
  });
  assert.equal(follow(db, "barrel.ts", "own"), "barrel.ts#own", "a named export wins");
  assert.equal(follow(db, "barrel.ts", "both"), "shared.ts#both", "one export, reached twice");
  assert.equal(follow(db, "barrel.ts", "deep"), "deep.ts#deep", "through an imported name");
  assert.equal(follow(db, "barrel.ts", "clash"), "ambiguous");
  assert.equal(follow(db, "barrel.ts", "z"), "external zod");
  assert.equal(follow(db, "barrel.ts", "maybe"), "external zod", "zod may export it");
  assert.equal(follow(db, "barrel.ts", "config"), "config.json#default");
  assert.equal(follow(db, "barrel.ts", "gone"), "not-found");
  assert.equal(follow(db, "barrel.ts", "default"), "not-found", "a star skips the default");
  assert.equal(follow(db, "loop1.ts", "a"), "not-found");
  assert.equal(follow(db, "loop1.ts", "b"), "not-found");
});

test("a type does not make a value of the same name ambiguous", (t) => {
  const db = indexFiles(t, {
    "mixed.ts": 'export * from "./type";\nexport * from "./value";\n',
    "types.ts": 'export * from "./type";\nexport * from "./interface";\n',
    "value.ts": "export const X = 1;\n",
    "type.ts": "export type X = string;\n",
    "interface.ts": "export interface X {}\n",
  });
  assert.equal(follow(db, "mixed.ts", "X"), "value.ts#X");
  assert.equal(follow(db, "types.ts", "X"), "ambiguous");
});

test("a name exported as a value and as a type leads to the value", (t) => {
  const db = indexFiles(t, {
    "a.ts": "export type User = { id: number };\nexport const User = 1;\n",
  });
  const user = resolveExportChain(db, "a.ts", "User");
  assert.ok(user.status === "resolved");
  assert.deepEqual([user.symbol?.kind, user.isTypeOnly], ["const", false]);
});

test("finds symbols by name and prefix", (t) => {
  const db = indexFiles(t, {
    "a.ts": "export const user = 1;\nexport class User {}\nexport function userName() {}\n",
    "b.ts":
      "const _private = 1;\nconst xprivate = 1;\nconst $el = 1;\nclass Useful { user() {} }\n",
  });
  const names = (query: string, options = {}) =>
    z
      .array(CodeSymbolSchema)
      .parse(findSymbols(db, query, options))
      .map(({ path, name, kind }) => `${path} ${name} ${kind}`);

  assert.deepEqual(names("User"), [
    "a.ts User class",
    "a.ts user const",
    "b.ts user method",
    "a.ts userName function",
  ]);
  assert.deepEqual(names("use", { limit: 1 }), ["b.ts Useful class"]);
  assert.deepEqual(names("_"), ["b.ts _private const"], "not a wildcard");
  assert.deepEqual(names("%"), []);
  assert.deepEqual(names("$el"), ["b.ts $el const"]);
  assert.deepEqual(names(""), []);
  assert.deepEqual(names("nothing"), []);
  // SQLite would read -1 as "no limit".
  for (const limit of [-1, 0, 1.5, 501, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => findSymbols(db, "user", { limit }), RangeError, String(limit));
  }
});

test("symbol search and dependents use an index", (t) => {
  const db = indexFixture(t);
  const plan = (sql: string) =>
    db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => String(row["detail"]))
      .join("\n");
  assert.match(
    plan("SELECT * FROM symbols WHERE name >= 'a' COLLATE NOCASE AND name < 'b' COLLATE NOCASE"),
    /USING INDEX symbols_name/,
  );
  assert.match(
    plan("SELECT * FROM imports WHERE resolved_path = 'a.ts'"),
    /USING INDEX imports_resolved_path/,
  );
});
