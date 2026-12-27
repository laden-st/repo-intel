import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { IndexResultSchema } from "@repo-intel/core";

import {
  copyFixture,
  createRepo,
  createTempDirectory,
  writeRepoFile,
} from "../../core/test/helpers.ts";
import { inParallel, runCli, runJson } from "./helpers.ts";

const index = (repo: string, ...args: string[]) =>
  runJson(IndexResultSchema, "index", "--no-vectors", "--repo", repo, ...args);

test("indexes a repository, and a second time parses nothing", async (t) => {
  const repo = copyFixture(t);
  const first = await index(repo);
  assert.equal(first.scan.added, 23);
  assert.equal(first.scan.parsed, 23);
  assert.deepEqual([first.restarts, first.embed, first.embedError], [0, null, null]);
  assert.ok(first.scan.skipped.some(({ path, reason }) => path === ".env" && reason === "denied"));
  assert.equal(readFileSync(join(repo, ".repo-intel/.gitignore"), "utf8"), "*\n");

  const second = await index(repo);
  assert.deepEqual([second.scan.parsed, second.scan.unchanged, second.restarts], [0, 23, 0]);

  const { code, stdout, stderr } = await runCli("index", "--no-vectors", "--repo", repo);
  assert.equal(code, 0);
  assert.match(stdout, /^Indexed 23 files in .*0 parsed\nSkipped: \d+ denied/);
  assert.equal(stderr, "");
});

test("without a model the index is still complete, and the reason is given", async (t) => {
  const repo = copyFixture(t);
  const cacheDir = createTempDirectory(t);
  const args = ["index", "--repo", repo, "--offline", "--cache-dir", cacheDir];
  const { code, stdout, stderr } = await runCli(...args, "--json");
  assert.equal(code, 0);
  const { scan, embed, embedError } = IndexResultSchema.parse(JSON.parse(stdout));
  assert.deepEqual([scan.indexed, embed], [23, null]);
  assert.match(embedError ?? "", /all-MiniLM-L6-v2 is not in /);
  assert.match(stderr, /Not all chunks have been embedded: .* is not in /);
  const found = await runCli("search", "capitalize", "--repo", repo, "--fts-only");
  assert.match(found.stdout, /^src\/utils\/strings\.ts:1-3 {2}capitalize/);
});

async function refuses(
  t: TestContext,
  link: (repo: string, outside: string) => void,
): Promise<void> {
  const repo = createRepo(t, { "a.ts": "export {};\n" });
  const outside = createTempDirectory(t);
  link(repo, outside);
  const { code, stderr } = await runCli("index", "--no-vectors", "--repo", repo);
  assert.equal(code, 1);
  assert.match(stderr, /is a link\. Remove it, or choose another place with --db/);
  assert.deepEqual(readdirSync(outside), []);
}

test("does not write through a link that comes with the repository", async (t) => {
  await refuses(t, (repo, outside) => symlinkSync(outside, join(repo, ".repo-intel"), "junction"));
  const files = ["", "-wal", "-shm", "-journal", "-lock", "-lock-journal"];
  await inParallel(files, (suffix) =>
    refuses(t, (repo, outside) => {
      writeRepoFile(repo, ".repo-intel/.gitignore", "");
      // A directory link needs no privileges on Windows, and it stands for any link.
      symlinkSync(outside, join(repo, `.repo-intel/index.db${suffix}`), "junction");
    }),
  );
  // The target of the second one does not exist, and writing to the link could create it.
  await inParallel(["", "new"], (target) =>
    refuses(t, (repo, outside) => {
      mkdirSync(join(repo, ".repo-intel"));
      symlinkSync(join(outside, target), join(repo, ".repo-intel/.gitignore"), "junction");
    }),
  );
});

test("a failure is an error, not a crash to recover from", async (t) => {
  const missing = await runCli(
    "index",
    "--no-vectors",
    "--repo",
    join(createTempDirectory(t), "x"),
  );
  assert.deepEqual([missing.code, missing.stdout], [1, ""]);
  assert.match(missing.stderr, /^error: Path does not exist/);

  const repo = createRepo(t, { "a.ts": "export {};\n", ".gitignore": "# x\n".repeat(300_000) });
  const { code, stdout, stderr } = await runCli("index", "--no-vectors", "--repo", repo);
  assert.deepEqual([code, stdout], [1, ""]);
  assert.equal(stderr, "error: .gitignore is too large: 1200000 bytes\n");
  assert.ok(existsSync(join(repo, ".repo-intel/index.db")));
});
