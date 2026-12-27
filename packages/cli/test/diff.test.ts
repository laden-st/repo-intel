import assert from "node:assert/strict";
import { test } from "node:test";

import { DiffImpactSchema } from "@repo-intel/core";

import { createGitRepo } from "../../core/test/git-repo.ts";
import { buildIndex, createRepo, writeRepoFile } from "../../core/test/helpers.ts";
import { runCli, runJson } from "./helpers.ts";

const FILES = {
  "a.ts": "export const a = 1;\n",
  "b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
  "c.ts": 'import type { b } from "./b.ts";\nexport type C = typeof b;\n',
};

test("lists what has changed and what it can affect", async (t) => {
  const repo = createGitRepo(t, FILES);
  buildIndex(repo.path);
  const run = (...args: string[]) => runCli("diff", "--repo", repo.path, ...args);
  const commit = repo.git("rev-parse", "HEAD");
  const short = commit.slice(0, 10);
  assert.deepEqual(await run(), {
    code: 0,
    stdout: `Nothing that the index knows has changed since ${short}\n`,
    stderr: "",
  });

  writeRepoFile(repo.path, "a.ts", "export const a = 2;\n");
  repo.commitAll();
  writeRepoFile(repo.path, "new.ts", "export {};\n");
  repo.git("add", "new.ts");
  const { code, stdout } = await run("--base", commit);
  assert.equal(code, 0);
  // The index is older than the new file, which git does not list among those of the old commit.
  assert.equal(stdout, `Changed since ${short}:\nM  a.ts\n\nCan be affected:\n1  b.ts\n2  c.ts\n`);
  const result = await runJson(
    DiffImpactSchema,
    "diff",
    "--repo",
    repo.path,
    "--base",
    commit,
    "--no-type-only",
    "--depth=5",
  );
  assert.deepEqual(result, {
    base: commit,
    changed: [{ path: "a.ts", change: "modified", isKnown: true }],
    impacted: [{ path: "b.ts", depth: 1 }],
  });
});

test("says what is wrong, with nothing on stdout", async (t) => {
  const repo = createGitRepo(t, FILES);
  const plain = createRepo(t, FILES);
  buildIndex(repo.path);
  buildIndex(plain);
  const CASES: [args: string[], code: number, message: RegExp][] = [
    [["--repo", plain], 1, /^error: .* is not the top directory of a git working tree\n$/],
    [["--repo", repo.path, "--base", "nope"], 1, /^error: There is no commit "nope"\n$/],
    [["--repo", repo.path, "--base=--output=x"], 1, /^error: Not the name of a commit/],
    [["--repo", repo.path, "--base", "--output=x"], 2, /^error: Option '--base' argument is/],
    [["--repo", repo.path, "main"], 2, /^error: diff takes no arguments/],
    [["--repo", repo.path, "--depth", "0"], 2, /^error: --depth must be/],
  ];
  await Promise.all(
    CASES.map(async ([args, expected, message]) => {
      const { code, stdout, stderr } = await runCli("diff", ...args);
      assert.deepEqual([code, stdout], [expected, ""], args.join(" "));
      assert.match(stderr, message);
    }),
  );
});
