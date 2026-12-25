import assert from "node:assert/strict";
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  CitationResultSchema,
  CodeSymbolSchema,
  embedPendingChunks,
  ExportResolutionSchema,
  FileDependencySchema,
  FileDependentSchema,
  ImpactedFileSchema,
  ImportCycleSchema,
  IndexStatusSchema,
  openDatabase,
  SearchResultSchema,
} from "@repo-intel/core";

import {
  copyFixture,
  createFakeEmbedder,
  createRepo,
  createTempDirectory,
  writeRepoFile,
} from "../../core/test/helpers.ts";
import { inParallel, runCli, runJson } from "./helpers.ts";

/** One valid call of every command that reads the index. */
const READ_COMMANDS = [
  ["status"],
  ["search", "capitalize"],
  ["symbol", "add"],
  ["deps", "src/index.ts"],
  ["dependents", "src/types.ts"],
  ["cycles"],
  ["impact", "src/utils/math.ts"],
  ["export", "src/index.ts", "add"],
  ["cite", "src/index.ts:1"],
];

test("answers every question about the fixture, without network and without the model", async (t) => {
  const repo = copyFixture(t);
  assert.equal((await runCli("index", "--no-vectors", "--repo", repo)).code, 0);
  const at = ["--repo", repo];

  const [status, found, symbols, deps, dependents, cycles, impact, exported, citation] =
    await Promise.all([
      runJson(IndexStatusSchema, "status", ...at),
      runJson(SearchResultSchema, "search", "capitalize text", "--lang", "typescript", ...at),
      runJson(CodeSymbolSchema.array(), "symbol", "Report", "--limit", "1", ...at),
      runJson(
        FileDependencySchema.array(),
        "deps",
        "src/features/user-service.ts",
        "--no-type-only",
        ...at,
      ),
      runJson(FileDependentSchema.array(), "dependents", "src\\utils\\math.ts", ...at),
      runJson(ImportCycleSchema.array(), "cycles", ...at),
      runJson(ImpactedFileSchema.array(), "impact", "src/utils/math.ts", "--depth", "1", ...at),
      runJson(ExportResolutionSchema, "export", "src/index.ts", "sum", ...at),
      runJson(CitationResultSchema, "cite", "src/index.ts:1-2", ...at),
    ]);

  assert.deepEqual([status.schemaVersion, status.files, status.embeddingSpace], [3, 23, null]);
  assert.equal(status.pendingChunks, status.chunks);
  assert.deepEqual([status.parseErrors, status.brokenConfigs], [[], []]);
  assert.equal(found.mode, "fts-only");
  assert.equal(found.hits[0]?.path, "src/utils/strings.ts");
  assert.deepEqual(
    symbols.map(({ name, startLine }) => [name, startLine]),
    [["Report", 5]],
  );
  assert.deepEqual(
    deps.map(({ path }) => path),
    ["src/utils/index.ts"],
  );
  assert.deepEqual(
    new Set(dependents.map(({ path }) => path)),
    new Set(["src/features/esm-style.ts", "src/utils/index.ts"]),
  );
  assert.deepEqual(cycles, [{ files: ["src/cycle/a.ts", "src/cycle/b.ts"] }]);
  assert.ok(impact.length === 2 && impact.every(({ depth }) => depth === 1));
  assert.ok(exported.status === "resolved");
  assert.deepEqual(exported.target, { path: "src/utils/math.ts", exportName: "add" });
  assert.equal(citation.valid, true);
});

test("prints results for people, and says when there are none", async (t) => {
  const repo = copyFixture(t);
  await runCli("index", "--no-vectors", "--repo", repo);
  const expected: [string[], RegExp][] = [
    [["status"], /^Files: 23, symbols: \d+/],
    [["search", "capitalize"], /^src\/utils\/strings\.ts:1-3 {2}capitalize {2}\[fts\]\n {4}export/],
    [["search", "zzzzzz"], /^Nothing found\n$/],
    [["symbol", "Report"], /^src\/features\/report\.ts:5 {2}class {2}export class Report\n$/],
    [["deps", "src/types.ts"], /^Nothing found\n$/],
    [["deps", "src/features/packages.ts"], /node:path -> builtin\n.*zod -> external\n$/],
    [["dependents", "src/types.ts"], /src\/index\.ts:6 {2}\.\/types {2}\(type only\)/],
    [["cycles"], /^src\/cycle\/a\.ts {2}src\/cycle\/b\.ts\n$/],
    [["impact", "src/cycle/b.ts"], /^1 {2}src\/cycle\/a\.ts\n2 {2}src\/index\.ts\n$/],
    [["export", "src/index.ts", "add"], /-> src\/utils\/math\.ts:1-3 {2}export function add/],
    [["export", "src/index.ts", "nothing"], /^Not found\n$/],
    [["cite", "src/index.ts:2"], /^valid: src\/index\.ts:2-2\n$/],
  ];
  await inParallel(expected, async ([args, pattern]) => {
    const { code, stdout } = await runCli(...args, "--repo", repo);
    assert.equal(code, 0, args.join(" "));
    assert.match(stdout, pattern, args.join(" "));
  });
});

test("a citation that is not valid ends with 1 and still prints its result", async (t) => {
  const repo = copyFixture(t);
  await runCli("index", "--no-vectors", "--repo", repo);
  const expected = {
    "src/index.ts:999": "OUT_OF_RANGE",
    "../secret.ts:1": "INVALID_PATH",
    ".env:1": "DENIED",
    ".env::$DATA:1": "INVALID_PATH",
    "src/missing.ts:1": "NOT_INDEXED",
    nonsense: "INVALID_FORMAT",
  };
  await inParallel(Object.entries(expected), async ([citation, expectedCode]) => {
    const { code, stdout } = await runCli("cite", citation, "--repo", repo, "--json");
    assert.equal(code, 1, citation);
    const result = CitationResultSchema.parse(JSON.parse(stdout));
    assert.equal(!result.valid && result.code, expectedCode, citation);
  });
});

test("rejects every path that leads out of the repository or to a secret", async (t) => {
  const repo = copyFixture(t);
  const outside = createTempDirectory(t);
  writeRepoFile(outside, "secret.ts", "export const secret = 1;\n");
  symlinkSync(outside, join(repo, "src/linked"), "junction");
  await runCli("index", "--no-vectors", "--repo", repo);

  const paths: [string, RegExp][] = [
    ["../secret.ts", /outside the repository/],
    ["src\\..\\..\\secret.ts", /outside the repository/],
    [join(outside, "secret.ts"), /outside the repository/],
    ["src/linked/secret.ts", /outside the repository/],
    [".env", /never indexed or returned/],
    [".repo-intel/index.db", /never indexed or returned/],
    ["src/missing.ts", /does not exist/],
    // Exists, but is not in the index.
    ["package.json", /not in the index/],
  ];
  if (process.platform === "win32") {
    paths.push([".env::$DATA", /Invalid path/], ["C:secret.ts", /Invalid path/]);
  }
  // Every path with one command, and every command with some paths.
  const calls = paths.flatMap(([path, reason], index) =>
    [
      ["deps", path],
      ["dependents", path],
      ["impact", path],
      ["export", path, "x"],
    ]
      .slice(0, index % 4 === 0 ? 4 : 1)
      .map((args) => ({ args, reason })),
  );
  await inParallel(calls, async ({ args, reason }) => {
    const { code, stdout, stderr } = await runCli(...args, "--repo", repo, "--json");
    assert.deepEqual([code, stdout], [1, ""], args.join(" "));
    assert.match(stderr, reason, args.join(" "));
    assert.doesNotMatch(stderr, /REPO_INTEL_CANARY|secret = 1/);
  });
});

test("commands that read do not create an index, nor change one", async (t) => {
  const repo = copyFixture(t);
  await inParallel(READ_COMMANDS, async (args) => {
    const { code, stdout, stderr } = await runCli(...args, "--repo", repo);
    assert.deepEqual([code, stdout], [1, ""], args.join(" "));
    assert.match(stderr, /There is no index at .*index\.db\. Run "repo-intel index" first/);
  });
  assert.equal(existsSync(join(repo, ".repo-intel")), false);

  // An index from an earlier version is not upgraded on the way.
  const location = join(createTempDirectory(t), "index.db");
  const { db } = openDatabase(location);
  db.exec("PRAGMA user_version = 2");
  db.close();
  const { code, stderr } = await runCli("status", "--repo", repo, "--db", location);
  assert.equal(code, 1);
  assert.match(stderr, /schema version 2, but 3 is needed: index the repository again/);
});

test("vectors of another model are not used, and the model is not loaded for them", async (t) => {
  const repo = copyFixture(t);
  await runCli("index", "--no-vectors", "--repo", repo);
  const { db, vectors } = openDatabase(join(repo, ".repo-intel/index.db"));
  await embedPendingChunks({ db, vectors, embedder: createFakeEmbedder("another-model") });
  db.close();

  const args = ["search", "capitalize", "--repo", repo, "--offline"];
  const { code, stdout, stderr } = await runCli(...args, "--json");
  assert.equal(code, 0);
  const result = SearchResultSchema.parse(JSON.parse(stdout));
  assert.ok(result.mode === "fts-only" && result.hits.length > 0);
  assert.match(result.vectorReason, /vectors of another-model \(q8\), not of Xenova/);
  assert.match(stderr, /Searched by words only: The index has vectors of another-model/);

  const status = await runJson(IndexStatusSchema, "status", "--repo", repo);
  assert.deepEqual([status.embeddingSpace?.model, status.pendingChunks], ["another-model", 0]);
  // Not even that much is looked at when only words are wanted.
  for (const flag of ["--fts-only", "--no-vectors"]) {
    // oxlint-disable-next-line no-await-in-loop -- Two calls.
    assert.equal((await runCli(...args, flag)).stderr, "");
  }
});

test("CRLF line ends in the code are not printed as characters", async (t) => {
  const lines = ["/** Doc", " * of two lines */", "export function hello(", "  a: string,", ") {}"];
  const repo = createRepo(t, { "a.ts": `${lines.join("\r\n")}\r\n` });
  await runCli("index", "--no-vectors", "--repo", repo);
  await inParallel(["search", "symbol"], async (command) => {
    const { stdout } = await runCli(command, "hello", "--repo", repo);
    assert.match(stdout, /export function hello\(/);
    assert.doesNotMatch(stdout, /\r|u000d/);
  });
});

test("code cannot send control characters to the terminal", async (t) => {
  const source = 'export const title = "\u001B]0;owned\u0007 \u009B31m \u202E reversed";\n';
  const repo = createRepo(t, { "a.ts": source });
  await runCli("index", "--no-vectors", "--repo", repo);
  for (const args of [
    ["search", "title"],
    ["symbol", "title"],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Two commands.
    const [text, json] = await Promise.all([
      runCli(...args, "--repo", repo),
      runCli(...args, "--repo", repo, "--json"),
    ]);
    for (const { stdout } of [text, json]) {
      assert.match(stdout, /owned/);
      // oxlint-disable-next-line no-control-regex -- That is what must not be there.
      assert.doesNotMatch(stdout, /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u202A-\u202E]/);
    }
    assert.ok(JSON.stringify(JSON.parse(json.stdout)).includes("\u202E"), "JSON keeps the value");
  }
});
