import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { IndexResultSchema } from "@repo-intel/core";

import { lockIndex } from "../../core/src/db/lock.ts";
import {
  CLI,
  createRepo,
  createTempDirectory,
  GUARD,
  onCleanup,
  writeRepoFile,
} from "../../core/test/helpers.ts";
import { waitUntil } from "../../core/test/processes.ts";
import { runCli } from "./helpers.ts";

function startWatch(t: TestContext, repo: string, ...args: string[]) {
  const child = spawn(process.execPath, [CLI, "watch", "--repo", repo, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_OPTIONS: `--import=${GUARD}` },
  });
  const closed = once(child, "close");
  onCleanup(t, async () => {
    child.kill("SIGKILL");
    await closed;
  });
  const written = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8").on("data", (chunk: string) => (written[name] += chunk));
  }
  return { child, closed, written };
}

test("watch prints one result for each change", async (t) => {
  const repo = createRepo(t, { "a.ts": "export const a = 1;\n" });
  const text = startWatch(t, repo, "--no-vectors");
  await waitUntil("it watches", () => /^Watching .*repo for changes$/m.test(text.written.stderr));
  assert.match(text.written.stdout, /^Indexed 1 files in .*: 1 added/);
  writeRepoFile(repo, "b.ts", "export {\n");
  await waitUntil("the file is indexed", () => /Not parsed: b\.ts/.test(text.written.stdout));
  assert.match(text.written.stdout, /\nIndexed 2 files in .*: 1 added, 0 changed.*\nNot parsed: /);
});

test("watch --json prints one result on each line, and goes on without a model", async (t) => {
  const repo = createRepo(t, { "a.ts": "export const a = 1;\n" });
  const args = ["--json", "--offline", "--cache-dir", createTempDirectory(t)];
  const { written, child, closed } = startWatch(t, repo, ...args);
  await waitUntil("the model is missing", () => /Going on without/.test(written.stderr));
  writeRepoFile(repo, "a.ts", "export const a = 2;\n");
  await waitUntil("there are two lines", () => written.stdout.split("\n").length === 3);
  const results = written.stdout.trim().split("\n");
  const scans = results.map((line) => IndexResultSchema.parse(JSON.parse(line)).scan);
  assert.deepEqual(
    scans.map(({ added, changed }) => [added, changed]),
    [
      [1, 0],
      [0, 1],
    ],
  );

  // Like `watch | head -2`.
  child.stdout.destroy();
  writeRepoFile(repo, "a.ts", "export const a = 3;\n");
  assert.deepEqual(await closed, [0, null]);
});

test("watch and index do not start if they cannot do their work", async (t) => {
  const repo = createRepo(t, { "a.ts": "export {};\n", "repo-intel.json": '{ "deny": [] }' });
  for (const command of ["watch", "index"]) {
    // oxlint-disable-next-line no-await-in-loop -- Both would write to the same index.
    const { code, stdout, stderr } = await runCli(command, "--no-vectors", "--repo", repo);
    assert.deepEqual([code, stdout], [1, ""]);
    assert.equal(stderr, 'error: repo-intel.json: Unrecognized key: "deny"\n');
  }
  const unlock = lockIndex(join(repo, ".repo-intel/index.db"));
  onCleanup(t, unlock);
  const { code, stdout, stderr } = await runCli("index", "--no-vectors", "--repo", repo);
  assert.deepEqual([code, stdout], [1, ""]);
  assert.match(stderr, /^error: The index is being updated by another program\. Try again/);
});
