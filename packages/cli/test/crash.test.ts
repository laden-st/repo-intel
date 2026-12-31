import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { IndexResultSchema, IndexStatusSchema, openDatabase } from "@repo-intel/core";

import {
  copyFixture,
  createRepo,
  createTempDirectory,
  writeCrashingFile,
  writeRepoFile,
} from "../../core/test/helpers.ts";
import { runCli, runJson } from "./helpers.ts";

const CRASHED = "Parser crashed (native stack overflow or fatal error)";

const index = (repo: string, ...args: string[]) =>
  runJson(IndexResultSchema, "index", "--no-vectors", "--repo", repo, ...args);

/** Everything in the index that must not depend on how often the scan was started again. */
function dump(location: string): unknown[] {
  const { db } = openDatabase(location, { readOnly: true });
  try {
    return [
      "SELECT path, content_hash, line_count, indexer_version, parse_error FROM files ORDER BY path",
      "SELECT path, name, kind, exported, start_line FROM symbols JOIN files ON files.id = file_id ORDER BY path, start_line, name",
      "SELECT path, specifier, resolution, resolved_path, line FROM imports JOIN files ON files.id = file_id ORDER BY path, line, specifier",
      "SELECT path, export_name, local_name, line FROM exports JOIN files ON files.id = file_id ORDER BY path, line, export_name",
      "SELECT path, chunks.content_hash, start_line FROM chunks JOIN files ON files.id = file_id ORDER BY path, start_line",
      "SELECT key, value FROM index_state ORDER BY key",
    ].map((sql) => db.prepare(sql).all());
  } finally {
    db.close();
  }
}

test("a file that crashes the parser costs neither the index nor another crash", async (t) => {
  const repo = copyFixture(t);
  writeRepoFile(repo, "src/evil.ts", "export const before = 1;\n");
  writeRepoFile(repo, "src/uses-evil.ts", 'import { before } from "./evil";\n');
  await index(repo);

  // It had symbols, and it is neither the first nor the last file.
  writeCrashingFile(repo, "src/evil.ts");
  writeRepoFile(repo, "src/zz-new.ts", "export const after = 1;\n");
  const { code, stdout, stderr } = await runCli("index", "--no-vectors", "--repo", repo, "--json");
  assert.equal(code, 0);
  if (process.platform === "win32") assert.match(stderr, /0xC00000FD/, "a real stack overflow");
  assert.match(stderr, /The parser crashed on src\/evil\.ts/);
  const { scan, restarts } = IndexResultSchema.parse(JSON.parse(stdout));
  assert.equal(restarts, 1);
  const { indexed, added, changed, unchanged, removed, parsed, parseErrors } = scan;
  assert.deepEqual(
    { indexed, added, changed, unchanged, removed, parsed },
    { indexed: 26, added: 1, changed: 1, unchanged: 24, removed: 0, parsed: 2 },
  );
  assert.deepEqual(parseErrors, [{ path: "src/evil.ts", message: CRASHED }]);

  const location = join(repo, ".repo-intel/index.db");
  const [files, symbols, imports] = dump(location) as Record<string, unknown>[][];
  const evil = files?.find((row) => row["path"] === "src/evil.ts");
  assert.equal(evil?.["parse_error"], CRASHED);
  assert.ok(!symbols?.some((row) => row["path"] === "src/evil.ts"), "its old symbols are gone");
  assert.ok(
    symbols?.some((row) => row["path"] === "src/zz-new.ts"),
    "later files are indexed",
  );
  const link = imports?.find((row) => row["path"] === "src/uses-evil.ts");
  assert.equal(link?.["resolved_path"], "src/evil.ts", "imports are resolved");

  const again = await index(repo);
  assert.deepEqual([again.scan.parsed, again.restarts, again.scan.parseErrors], [0, 0, []]);
  const status = await runJson(IndexStatusSchema, "status", "--repo", repo);
  assert.deepEqual(status.parseErrors, [{ path: "src/evil.ts", message: CRASHED }]);

  // Once it is repaired, it is a file like any other.
  writeRepoFile(repo, "src/evil.ts", "export const before = 2;\n");
  const repaired = await index(repo);
  assert.deepEqual([repaired.scan.parsed, repaired.restarts], [1, 0]);
  assert.deepEqual((await runJson(IndexStatusSchema, "status", "--repo", repo)).parseErrors, []);
});

test("a scan with several crashes reports and stores the same as a scan without", async (t) => {
  const repo = copyFixture(t);
  // The first file of all, one in the middle and the last one.
  const crashing = ["a.ts", "src/features/evil.ts", "zz.ts"];
  for (const path of crashing) writeCrashingFile(repo, path);
  const { code, stdout, stderr } = await runCli("index", "--no-vectors", "--repo", repo, "--json");
  // Only shown, with the exit codes: another one than for a stack overflow would go unnoticed here.
  for (const line of stderr.split(/\r?\n/)) {
    if (line.includes("The parser crashed on")) t.diagnostic(line);
  }
  assert.equal(code, 0, stderr);
  const { scan, restarts } = IndexResultSchema.parse(JSON.parse(stdout));
  assert.equal(restarts, 3);
  assert.deepEqual([scan.indexed, scan.added, scan.unchanged, scan.parsed], [26, 26, 0, 26]);
  assert.ok(scan.hashed >= scan.parsed);
  assert.deepEqual(
    scan.parseErrors,
    crashing.map((path) => ({ path, message: CRASHED })),
  );

  // The tree is the same for an index that knows the files already and for one that does not.
  const [files, symbols, imports, exports] = dump(join(repo, ".repo-intel/index.db"));
  for (const path of crashing) rmSync(join(repo, path));
  const clean = join(createTempDirectory(t), "clean", "index.db");
  assert.equal((await index(repo, "--db", clean)).restarts, 0);
  const expected = dump(clean);
  assert.equal((files as unknown[]).length, (expected[0] as unknown[]).length + 3);
  assert.deepEqual([symbols, imports, exports], expected.slice(1, 4));
});

test("the same braces on a single line are minified code and never reach the parser", async (t) => {
  const braces = "{".repeat(5125) + "}".repeat(5125);
  const { scan, restarts } = await index(createRepo(t, { "one-line.ts": braces }));
  assert.deepEqual([restarts, scan.indexed], [0, 0]);
  assert.deepEqual(scan.skipped, [
    { path: ".repo-intel", reason: "denied" },
    { path: "one-line.ts", reason: "minified" },
  ]);
});
