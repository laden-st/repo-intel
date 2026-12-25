import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";

import { openRepoRoot, PathError, resolveInRepo, type PathErrorCode } from "../src/index.ts";
import { copyFixture, createTempDirectory, FIXTURE, writeRepoFile } from "./helpers.ts";

const root = openRepoRoot(FIXTURE);
const onWindows = process.platform === "win32";

function assertRejected(input: string, code: PathErrorCode, repo = root): void {
  assert.throws(
    () => resolveInRepo(repo, input),
    (error) => {
      assert.ok(error instanceof PathError, String(error));
      assert.equal(error.code, code, JSON.stringify(input));
      return true;
    },
  );
}

test("accepts both separators and returns a POSIX path", () => {
  const expected = {
    path: "src/utils/math.ts",
    absolutePath: join(root.path, "src", "utils", "math.ts"),
  };
  for (const input of [
    "src/utils/math.ts",
    "src\\utils\\math.ts",
    "./src/../src/utils/math.ts",
    join(root.path, "src/utils/math.ts"),
  ]) {
    assert.deepEqual(resolveInRepo(root, input), expected, input);
  }
  assert.equal(
    resolveInRepo(root, "src\\windows\\Path Utils.ts").path,
    "src/windows/Path Utils.ts",
  );
});

test("rejects traversal, whether or not the target exists", () => {
  const sibling = `../${basename(root.path)}-other/file.ts`;
  for (const input of [
    "..",
    "../",
    "../../package.json",
    "..\\..\\package.json",
    "src/../../../package.json",
    "src\\..\\..\\..\\package.json",
    "../no-such-file.ts",
    sibling,
    "/etc/passwd",
    "\\\\server\\share\\file.ts",
    "//server/share/file.ts",
  ]) {
    assertRejected(input, "OUTSIDE_ROOT");
  }
});

test("rejects secrets and directories that are never indexed", () => {
  for (const input of [
    ".env",
    ".ENV",
    ".env.production",
    ".env.",
    "src/config/.env.local",
    "src\\config\\.env.local",
    "src/../.env",
    join(root.path, ".env"),
    "certs/server.pem",
    "id_rsa",
    ".git/config",
    ".repo-intel/index.db",
    ".Repo-Intel",
    "node_modules/zod/index.js",
    "dist/index.js",
  ]) {
    assertRejected(input, "DENIED");
  }
});

test("rejects malformed, root and missing paths", () => {
  for (const input of ["", ".", "src/..", "src/index.ts\0.png"]) assertRejected(input, "INVALID");
  assertRejected("src/missing.ts", "NOT_FOUND");
  assertRejected("src/index.ts/child.ts", "NOT_FOUND");
});

test("rejects Windows path aliases", { skip: !onWindows && "Windows only" }, () => {
  for (const input of [
    ".env::$DATA",
    "src/config/.env.local::$DATA",
    "src/index.ts:hidden",
    "C:package.json",
    "\\\\?\\C:\\Windows\\win.ini",
  ]) {
    assertRejected(input, "INVALID");
  }
  assertRejected("C:\\Windows\\win.ini", "OUTSIDE_ROOT");
  assert.equal(resolveInRepo(root, "SRC/Index.TS").path, "src/index.ts");
});

test("rejects links that leave the repository", (t) => {
  const repo = copyFixture(t);
  const outside = createTempDirectory(t);
  writeRepoFile(outside, "secret.ts", "export const secret = 1;\n");
  symlinkSync(outside, join(repo, "src", "linked"), "junction");
  symlinkSync(join(repo, "src", "utils"), join(repo, "src", "inner"), "junction");

  const linkedRoot = openRepoRoot(repo);
  assertRejected("src/linked/secret.ts", "OUTSIDE_ROOT", linkedRoot);
  assert.equal(resolveInRepo(linkedRoot, "src/inner/math.ts").path, "src/utils/math.ts");
});

test("rejects a link with a harmless name that points to a denied directory", (t) => {
  const repo = copyFixture(t);
  writeRepoFile(repo, "node_modules/pkg/index.js", "module.exports = 1;\n");
  symlinkSync(join(repo, "node_modules"), join(repo, "vendor"), "junction");

  assertRejected("vendor/pkg/index.js", "DENIED", openRepoRoot(repo));
});

test("a root opened through a link accepts absolute paths written either way", (t) => {
  const repo = copyFixture(t);
  const alias = join(createTempDirectory(t), "alias");
  symlinkSync(repo, alias, "junction");

  const aliased = openRepoRoot(alias);
  assert.equal(aliased.path, realpathSync.native(repo));
  assert.equal(resolveInRepo(aliased, join(alias, "src/index.ts")).path, "src/index.ts");
  assert.equal(resolveInRepo(aliased, join(aliased.path, "src/index.ts")).path, "src/index.ts");
  assertRejected(join(alias, "..", "elsewhere.ts"), "OUTSIDE_ROOT", aliased);
});

test("the root must be an existing directory", (t) => {
  const directory = createTempDirectory(t);
  mkdirSync(join(directory, "repo"));
  assert.throws(() => openRepoRoot(join(directory, "missing")), { code: "NOT_FOUND" });
  assert.throws(() => openRepoRoot(join(FIXTURE, "package.json")), { code: "INVALID" });
});
