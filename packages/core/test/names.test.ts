// Names that Windows cannot tell apart or cannot have.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  findSymbols,
  getFileDependencies,
  PathError,
  resolveInRepo,
  validateCitation,
  type Database,
} from "../src/index.ts";
import {
  createLinks,
  createRepo,
  createTempDirectory,
  indexRepo,
  writeRepoFile,
} from "./helpers.ts";

const targetsOf = (db: Database, path: string) =>
  getFileDependencies(db, path).map(({ specifier, path: target }) => [specifier, target]);

const storedPaths = (db: Database) =>
  db
    .prepare("SELECT path FROM files ORDER BY path")
    .all()
    .map((row) => row["path"]);

test("files whose names differ only in case are two files, where the system can have both", (t) => {
  const repo = createRepo(t, {
    "src/Case.ts": "export const upper = 1;\n",
    "src/case.ts": "export const lower = 1;\nexport {};\n",
    "src/use.ts": 'import "./Case";\nimport "./case";\nimport "./CASE";\n',
  });
  if (readdirSync(join(repo, "src")).length < 3) return t.skip("One name for both in this system");
  const { root, db } = indexRepo(t, repo);
  assert.deepEqual(storedPaths(db), ["src/Case.ts", "src/case.ts", "src/use.ts"]);
  assert.deepEqual(targetsOf(db, "src/use.ts"), [
    ["./Case", "src/Case.ts"],
    ["./case", "src/case.ts"],
    ["./CASE", null],
  ]);
  assert.equal(findSymbols(db, "upper")[0]?.path, "src/Case.ts");
  assert.equal(resolveInRepo(root, "src/case.ts").path, "src/case.ts");
  assert.throws(
    () => resolveInRepo(root, "src/CASE.ts"),
    new PathError("NOT_FOUND", "src/CASE.ts"),
  );
  assert.equal(validateCitation(db, "src/case.ts:2").valid, true);
  assert.equal(validateCitation(db, "src/Case.ts:2").valid, false, "it has only one line");
});

test("a backslash in a name does not make it a path", (t) => {
  if (process.platform === "win32") return t.skip("Not on Windows, where it is a separator");
  const repo = createRepo(t, {
    "src/a/b.ts": "export {};\n",
    "src/only\\here.ts": "export {};\n",
    "..\\..\\up.ts": "export {};\n",
    "dir\\name/x.ts": "export {};\n",
    "src/use.ts": 'import "./a/b";\nimport "./only\\\\here";\n',
  });
  const { root, db, scan } = indexRepo(t, repo);
  const skipped = ["..\\..\\up.ts", "dir\\name", "src/only\\here.ts"];
  assert.deepEqual(
    scan().skipped,
    skipped.map((path) => ({ path, reason: "unsupported-name" })),
  );
  assert.deepEqual(storedPaths(db), ["src/a/b.ts", "src/use.ts"]);
  assert.deepEqual(targetsOf(db, "src/use.ts"), [
    ["./a/b", "src/a/b.ts"],
    ["./only\\here", null],
  ]);
  // In an input, it is a separator on every system.
  assert.equal(resolveInRepo(root, "src\\a\\b.ts").path, "src/a/b.ts");
});

test("an import of a name with a backslash does not lead to another file", (t) => {
  if (process.platform === "win32") return t.skip("Not on Windows, where it is a separator");
  const repo = createRepo(t, {
    "src/a\\b.ts": "export const odd = 1;\n",
    "src/a/b.ts": "export const plain = 1;\n",
    "src/dir\\c/d.ts": "export {};\n",
    "src/dir/c/d.ts": "export {};\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@odd": ["./src/a\\b.ts"] } } }),
    "src/use.ts": ["./a\\b", "./a/b", "./dir\\c/d", "@odd", "./link"]
      .map((specifier) => `import ${JSON.stringify(specifier)};\n`)
      .join(""),
  });
  assert.ok(createLinks(repo, { "src/link.ts": "src/a\\b.ts" }));
  assert.deepEqual(targetsOf(indexRepo(t, repo).db, "src/use.ts"), [
    ["./a\\b", null],
    ["./a/b", "src/a/b.ts"],
    ["./dir\\c/d", null],
    ["@odd", null],
    ["./link", null],
  ]);
});

test("a backslash in the path of the repository does not cost its imports", (t) => {
  if (process.platform === "win32") return t.skip("Not on Windows, where it is a separator");
  const repo = join(createTempDirectory(t), "odd\\name");
  const config = { compilerOptions: { paths: { "@a": ["./src/a.ts"] } } };
  writeRepoFile(repo, "src/a.ts", "export {};\n");
  writeRepoFile(repo, "tsconfig.json", JSON.stringify(config));
  writeRepoFile(repo, "src/use.ts", 'import "./a";\nimport "@a";\n');
  assert.deepEqual(targetsOf(indexRepo(t, repo).db, "src/use.ts"), [
    ["./a", "src/a.ts"],
    ["@a", "src/a.ts"],
  ]);
});
