import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { openDatabase, openRepoRoot } from "@repo-intel/core";

import {
  createRepo,
  createTempDirectory,
  onCleanup,
  writeRepoFile,
} from "../../core/test/helpers.ts";
import { withInterrupt } from "../src/interrupt.ts";
import { InterruptedError, scanIsolated } from "../src/scan/isolated.ts";
import { withJournal, readJournal } from "../src/scan/journal.ts";
import { writeCrashingFile } from "./helpers.ts";

const FAKE_CHILD = join(import.meta.dirname, "fake-child.ts");
/** The exit code of a stack overflow on Windows. Elsewhere it is cut to 253, which is a crash as well. */
const CRASH = 0xc00000fd;

function setUp(
  t: TestContext,
  files: Record<string, string> = { "a.ts": "export const a = 1;\n" },
) {
  const repo = createRepo(t, files);
  const location = join(createTempDirectory(t), "index.db");
  const { db } = openDatabase(location);
  onCleanup(t, () => db.close());
  const root = openRepoRoot(repo);
  const signal = new AbortController().signal;
  const scan = (options: Partial<Parameters<typeof scanIsolated>[0]> = {}) =>
    scanIsolated({ db, location, root, signal, ...options });
  const errors = () => db.prepare("SELECT path, parse_error FROM files ORDER BY path").all();
  return { repo, db, scan, errors };
}

/** Scans with a child that ends as described. */
function scanWithFake(
  t: TestContext,
  scan: ReturnType<typeof setUp>["scan"],
  behavior: { entry?: string; report?: string; code?: number; hang?: boolean },
  signal?: AbortSignal,
) {
  process.env["FAKE_CHILD"] = JSON.stringify(behavior);
  onCleanup(t, () => delete process.env["FAKE_CHILD"]);
  return scan({ child: FAKE_CHILD, ...(signal && { signal }) });
}

const entryFor = (path: string, contentHash = "0") =>
  JSON.stringify({ path, contentHash, change: "added" });

test("stops at the limit of crashes, and the next scan goes on from there", async (t) => {
  const { repo, scan, errors } = setUp(t);
  for (const name of ["b", "c", "d"]) writeCrashingFile(repo, `${name}.ts`);
  await assert.rejects(scan({ maxCrashes: 2 }), /crashed on 2 files\. .* run the command again/);
  // What the last process had not committed yet, such as a.ts, is parsed again.
  assert.deepEqual(
    errors()
      .filter((row) => row["parse_error"] !== null)
      .map((row) => row["path"]),
    ["b.ts", "c.ts"],
  );

  const { result, restarts } = await scan({ maxCrashes: 2 });
  assert.equal(restarts, 1, "only the file that was not reached before");
  assert.equal(result.indexed, 4);
});

test("gives up when the same file crashes again although it was to be left out", async (t) => {
  const { scan, errors } = setUp(t);
  // The hash is not that of the file, so the file cannot be marked.
  const scanning = scanWithFake(t, scan, { entry: entryFor("a.ts"), code: CRASH });
  await assert.rejects(scanning, /crashed twice on a\.ts/);
  assert.deepEqual(errors(), []);
});

test("a path in the journal cannot lead out of the repository", async (t) => {
  const { repo, scan, errors } = setUp(t);
  writeRepoFile(join(repo, ".."), "outside.ts", "export {};\n");
  writeRepoFile(repo, ".env", "SECRET=1\n");
  for (const path of ["../outside.ts", ".env"]) {
    // oxlint-disable-next-line no-await-in-loop -- The behavior is set in the environment.
    await assert.rejects(
      scanWithFake(t, scan, { entry: entryFor(path), code: CRASH }),
      /crashed twice/,
    );
  }
  assert.deepEqual(errors(), []);
});

test("blames no file when it cannot know which one it was", async (t) => {
  const { scan, errors } = setUp(t);
  const cases = {
    "nothing was started": { code: CRASH },
    "the last file was finished": { entry: `${entryFor("a.ts")}\n`, code: CRASH },
    "the entry is cut off": { entry: entryFor("a.ts").slice(0, 20), code: CRASH },
    "an exception in JavaScript": { entry: entryFor("a.ts"), code: 1 },
  };
  for (const [name, behavior] of Object.entries(cases)) {
    // oxlint-disable-next-line no-await-in-loop -- The behavior is set in the environment.
    await assert.rejects(scanWithFake(t, scan, behavior), /The scan ended unexpectedly/, name);
  }
  assert.deepEqual(errors(), []);
});

test("a process that ends well without a valid report is an error that says so", async (t) => {
  const { scan, errors } = setUp(t);
  for (const report of ["", "null", "{", '{"result":{}}']) {
    const behavior = { entry: entryFor("a.ts"), report, code: 0 };
    // oxlint-disable-next-line no-await-in-loop -- The behavior is set in the environment.
    await assert.rejects(scanWithFake(t, scan, behavior), {
      message: "The scan process ended without a valid report",
    });
  }
  assert.deepEqual(errors(), []);
});

test("an abort stops the child and leaves nothing behind", async (t) => {
  const { scan, errors } = setUp(t);
  // The place for temporary files, for this test alone.
  const temporary = createTempDirectory(t);
  const names = ["TEMP", "TMP", "TMPDIR"];
  const saved = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = temporary;
  onCleanup(t, () => {
    for (const [i, name] of names.entries()) {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    }
  });
  const controller = new AbortController();
  const scanning = scanWithFake(
    t,
    scan,
    { entry: entryFor("a.ts"), hang: true },
    controller.signal,
  );
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(scanning, InterruptedError);
  assert.deepEqual(errors(), [], "the file it worked on is not to blame");
  assert.deepEqual(readdirSync(temporary), []);
  await assert.rejects(scan({ signal: controller.signal }), InterruptedError, "aborted before");
});

test("on Windows, Ctrl+C in the child is not a crash", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows only");
  const { scan, errors } = setUp(t);
  const scanning = scanWithFake(t, scan, { entry: entryFor("a.ts"), code: 0xc000013a });
  await assert.rejects(scanning, InterruptedError);
  assert.deepEqual(errors(), []);
});

const listeners = () => process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");

test("the first signal aborts, a second one is left to its usual effect", async () => {
  const before = listeners();
  const aborted = await withInterrupt(async (signal) => {
    assert.equal(listeners(), before + 2);
    process.emit("SIGINT");
    assert.equal(listeners(), before, "nothing holds back a second signal");
    return signal.aborted;
  });
  assert.equal(aborted, true);
  await assert.rejects(
    withInterrupt(() => Promise.reject(new Error("task"))),
    /task/,
  );
  assert.equal(listeners(), before);
});

const file = (path: string) =>
  ({
    fileId: 1,
    path,
    language: "typescript",
    source: "",
    contentHash: "h",
    change: "added",
  }) as const;

const entry = (path: string) => ({ path, contentHash: "h", change: "added" });

test("the journal tells the file in progress from the finished ones", (t) => {
  const location = join(createTempDirectory(t), "journal");
  const { indexer, close } = withJournal(
    {
      version: "1",
      index({ path }) {
        if (path === "b\n.ts") throw new Error("crash");
        return {};
      },
    },
    location,
  );
  indexer.index(file("a.ts"));
  assert.throws(() => indexer.index(file("b\n.ts")), /crash/);
  close();
  assert.deepEqual(readJournal(location), { finished: [entry("a.ts")], current: entry("b\n.ts") });
});
