import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { IndexResultSchema } from "@repo-intel/core";

import { createRepo, createTempDirectory } from "../../core/test/helpers.ts";
import {
  countStored,
  findScanner,
  MANY,
  SIGNAL_TEST,
  startProgram,
  waitUntil,
  writeManyFiles,
  type Program,
} from "../../core/test/processes.ts";
import { runJson } from "./helpers.ts";

const CLI = join(import.meta.dirname, "../src/index.ts");
const INTERRUPTED = "Interrupted. What was finished is kept; run the command again to go on\n";

/** Runs `index` until a part of the repository is stored. */
async function startIndex(t: TestContext) {
  const repo = createRepo(t, {});
  writeManyFiles(repo);
  const temporary = createTempDirectory(t);
  const args = ["index", "--repo", repo, "--no-vectors", "--json"];
  const program = startProgram(t, CLI, args, { TMPDIR: temporary });
  const location = join(repo, ".repo-intel/index.db");
  await waitUntil("something is stored", () => countStored(location) > 0);
  return { repo, temporary, program, location };
}

/** The next run keeps what is there and adds the rest. */
async function assertGoesOn(repo: string, location: string): Promise<void> {
  const stored = countStored(location);
  assert.ok(stored > 0 && stored < MANY, `${stored} files were stored`);
  const { scan } = await runJson(IndexResultSchema, "index", "--repo", repo, "--no-vectors");
  assert.deepEqual([scan.unchanged, scan.added, scan.parsed], [stored, MANY - stored, scan.added]);
  assert.deepEqual([scan.indexed, scan.changed, scan.removed], [MANY, 0, 0]);
  assert.deepEqual([scan.parseErrors, scan.warnings], [[], []], "no file is to blame");
}

const WAYS: Record<string, (program: Program) => void> = {
  "Ctrl+C, which reaches the process that scans too": (program) => program.killGroup("SIGINT"),
  "SIGINT to the command alone": (program) => program.kill("SIGINT"),
  "SIGTERM to the command alone": (program) => program.kill("SIGTERM"),
  "SIGTERM to all of its processes": (program) => program.killGroup("SIGTERM"),
  "SIGTERM to the process that scans": (program) => process.kill(findScanner(program), "SIGTERM"),
};

for (const [name, interrupt] of Object.entries(WAYS)) {
  test(`index ends with 130 and can go on: ${name}`, SIGNAL_TEST, async (t) => {
    const { repo, temporary, program, location } = await startIndex(t);
    interrupt(program);
    assert.deepEqual(await program.exited, { code: 130, signal: null });
    assert.equal(program.hasProcesses(), false, "it ends after all that it has started");
    assert.deepEqual([program.written(), await program.stderr], ["", INTERRUPTED]);
    assert.deepEqual(readdirSync(temporary), []);
    await assertGoesOn(repo, location);
  });
}

test("a second Ctrl+C does not wait for the process that scans", SIGNAL_TEST, async (t) => {
  const { repo, program, location } = await startIndex(t);
  // It cannot end now, like one that is stuck in the system.
  const scanner = findScanner(program);
  process.kill(scanner, "SIGSTOP");
  program.kill("SIGINT");
  await sleep(300);
  assert.ok(program.isRunning(), "the first signal waits, so that nothing is left behind");
  program.kill("SIGINT");
  await waitUntil("the command has ended", () => !program.isRunning());

  // The first signal had already told it to end.
  process.kill(scanner, "SIGCONT");
  assert.deepEqual(await program.exited, { code: null, signal: "SIGINT" });
  await waitUntil("the process that scans has ended", () => !program.hasProcesses());
  await assertGoesOn(repo, location);
});
