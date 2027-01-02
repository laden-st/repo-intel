import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { IndexResultSchema } from "@repo-intel/core";

import { CLI, createRepo, createTempDirectory } from "../../core/test/helpers.ts";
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

const INTERRUPTED = "Interrupted. What was finished is kept; run the command again to go on\n";

/** Runs `index` until a part of the repository is stored. There the scan is held. */
async function startIndex(t: TestContext) {
  const repo = createRepo(t, {});
  writeManyFiles(repo);
  const temporary = createTempDirectory(t);
  const args = ["index", "--repo", repo, "--no-vectors", "--json"];
  const program = startProgram(t, CLI, args, { env: { TMPDIR: temporary }, isHeld: true });
  const location = join(repo, ".repo-intel/index.db");
  await program.waitForHold();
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

/** Runs `watch` until a part of a large repository is stored and the scan is held, or all of a small one. */
async function startWatch(t: TestContext, { isLarge }: { isLarge: boolean }) {
  const repo = createRepo(t, { "a.ts": "export {};\n" });
  if (isLarge) writeManyFiles(repo);
  const temporary = createTempDirectory(t);
  const args = ["watch", "--repo", repo, "--no-vectors", "--json"];
  const program = startProgram(t, CLI, args, { env: { TMPDIR: temporary }, isHeld: isLarge });
  const location = join(repo, ".repo-intel/index.db");
  if (isLarge) await program.waitForHold();
  await waitUntil("something is stored", () => countStored(location) > 0);
  // Not much later it does nothing but wait.
  if (!isLarge) await sleep(1500);
  return { repo, temporary, program, location };
}

for (const isLarge of [true, false]) {
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    for (const way of ["kill", "killGroup"] as const) {
      const when = isLarge ? "in the first scan" : "while it waits";
      test(`watch ends with 0 ${when}: ${name}, ${way}`, SIGNAL_TEST, async (t) => {
        const { repo, temporary, program, location } = await startWatch(t, { isLarge });
        const startedAt = performance.now();
        program[way](name);
        assert.deepEqual(await program.exited, { code: 0, signal: null });
        assert.ok(performance.now() - startedAt < 5000);
        assert.equal(program.hasProcesses(), false, "it ends after all that it has started");
        assert.match(await program.stderr, /(?:^|\n)Stopped\n$/);
        assert.deepEqual(readdirSync(temporary), []);
        if (!isLarge) return;
        const stored = countStored(location);
        assert.ok(stored > 0 && stored < MANY + 1, `${stored} files were stored`);
        const next = await runJson(IndexResultSchema, "index", "--repo", repo, "--no-vectors");
        assert.deepEqual([next.scan.unchanged, next.scan.indexed], [stored, MANY + 1]);
      });
    }
  }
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
