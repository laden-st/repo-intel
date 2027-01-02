import assert from "node:assert/strict";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { InterruptedError, openDatabase, openRepoRoot, scanIsolated } from "../src/index.ts";
import { classifyExit, createWatchdog } from "../src/scan/isolated.ts";
import { withJournal, readJournal } from "../src/scan/journal.ts";
import {
  createRepo,
  createTempDirectory,
  onCleanup,
  writeCrashingFile,
  writeRepoFile,
} from "./helpers.ts";
import { waitUntil } from "./processes.ts";

const FAKE_CHILD = join(import.meta.dirname, "fake-child.ts");
const HANGING_CHILD = join(import.meta.dirname, "hanging-child.ts");
const TIMED_OUT = "Indexing timed out (no result within the time limit)";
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
  const logged: string[] = [];
  const log = (message: string) => void logged.push(message);
  const scan = (options: Partial<Parameters<typeof scanIsolated>[0]> = {}) =>
    scanIsolated({ db, location, root, signal, log, ...options });
  const errors = () => db.prepare("SELECT path, parse_error FROM files ORDER BY path").all();
  return { repo, scan, errors, logged };
}

type Scan = ReturnType<typeof setUp>["scan"];

/** Scans with a child that ends as described. */
function scanWithFake(
  t: TestContext,
  scan: Scan,
  behavior: {
    journalAs?: "directory" | "nothing";
    entry?: string;
    report?: string;
    code?: number;
    hang?: boolean;
  },
  options: Parameters<Scan>[0] = {},
) {
  process.env["FAKE_CHILD"] = JSON.stringify(behavior);
  onCleanup(t, () => delete process.env["FAKE_CHILD"]);
  return scan({ child: FAKE_CHILD, ...options });
}

/** Scans with a child that hangs on some files, or in `finish()`. It needs up to a second to start. */
function scanWithHang(
  t: TestContext,
  scan: Scan,
  hangOn: string[],
  options: Parameters<Scan>[0] = {},
) {
  process.env["HANG_ON"] = JSON.stringify(hangOn);
  onCleanup(t, () => delete process.env["HANG_ON"]);
  const time = { fileTimeoutMs: 1000, idleTimeoutMs: 30_000, pollIntervalMs: 50 };
  return scan({ child: HANGING_CHILD, ...time, ...options });
}

/** Makes a place for temporary files that is for this test alone, and returns it. */
function useOwnTemporary(t: TestContext): string {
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
  return temporary;
}

const entryFor = (path: string, contentHash = "0") =>
  JSON.stringify({ path, contentHash, change: "added" });

test("stops at the limit of crashes, and the next scan goes on from there", async (t) => {
  const { repo, scan, errors, logged } = setUp(t);
  for (const name of ["b", "c", "d"]) writeCrashingFile(repo, `${name}.ts`);
  await assert.rejects(scan({ maxCrashes: 2 }), /crashed on 2 files\. .* run the command again/);
  // What the last process had not committed yet, such as a.ts, is parsed again.
  assert.deepEqual(
    errors()
      .filter((row) => row["parse_error"] !== null)
      .map((row) => row["path"]),
    ["b.ts", "c.ts"],
  );
  assert.match(
    logged.join("\n"),
    /^The parser crashed on b\.ts .*\nThe parser crashed on c\.ts .*$/,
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
    "there is no journal yet": { journalAs: "nothing", code: CRASH },
    "the last file was finished": { entry: `${entryFor("a.ts")}\n`, code: CRASH },
    "the entry is cut off": { entry: entryFor("a.ts").slice(0, 20), code: CRASH },
    "an exception in JavaScript": { entry: entryFor("a.ts"), code: 1 },
  } as const;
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
  const temporary = useOwnTemporary(t);
  const controller = new AbortController();
  const scanning = scanWithFake(
    t,
    scan,
    { entry: entryFor("a.ts"), hang: true },
    { signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(scanning, InterruptedError);
  assert.deepEqual(errors(), [], "the file it worked on is not to blame");
  assert.deepEqual(readdirSync(temporary), []);
  await assert.rejects(scan({ signal: controller.signal }), InterruptedError, "aborted before");
});

test("a file that takes too long is marked and left out until it changes", async (t) => {
  const { repo, scan, errors, logged } = setUp(t, {
    "a.ts": "export const a = 1;\n",
    "b.ts": "export const b = 1;\n",
    "c.ts": 'import "./b";\n',
  });
  const { result, restarts } = await scanWithHang(t, scan, ["b.ts"]);
  assert.deepEqual([restarts, result.indexed, result.added, result.parsed], [1, 3, 3, 3]);
  assert.deepEqual(result.parseErrors, [{ path: "b.ts", message: TIMED_OUT }]);
  const problem =
    "Indexing took too long for b.ts (no progress for 1 s); going on without this file";
  assert.deepEqual(logged, [problem]);
  assert.deepEqual(
    errors().map((row) => row["parse_error"]),
    [null, TIMED_OUT, null],
  );

  const again = await scanWithHang(t, scan, ["b.ts"]);
  assert.deepEqual([again.restarts, again.result.parsed], [0, 0], "it is not tried again");
  writeRepoFile(repo, "b.ts", "export const b = 2;\n");
  assert.equal((await scan()).result.parsed, 1);
  assert.ok(errors().every((row) => row["parse_error"] === null));
});

test("stops at the limit of files that take too long", async (t) => {
  const files = ["b.ts", "c.ts", "d.ts"];
  const { scan, errors } = setUp(t, Object.fromEntries(files.map((path) => [path, "x;\n"])));
  await assert.rejects(
    scanWithHang(t, scan, files, { maxTimeouts: 2 }),
    /took too long for 2 files\. .* run the command again/,
  );
  assert.deepEqual(
    errors().map((row) => [row["path"], row["parse_error"]]),
    [
      ["b.ts", TIMED_OUT],
      ["c.ts", TIMED_OUT],
    ],
  );
});

test("no file is to blame when the scan stops between files", async (t) => {
  const { scan, errors } = setUp(t);
  const message = /timed out while no file was being indexed \(no progress for/;
  await assert.rejects(
    scanWithFake(
      t,
      scan,
      { journalAs: "nothing", hang: true },
      { idleTimeoutMs: 300, pollIntervalMs: 50 },
    ),
    message,
    "at the start",
  );
  assert.deepEqual(errors(), []);
  await assert.rejects(scanWithHang(t, scan, ["finish()"], { idleTimeoutMs: 2500 }), message);
  const [a] = errors();
  assert.deepEqual([a?.["path"], a?.["parse_error"]], ["a.ts", null], "the last file is fine");
});

test("a journal that cannot be read ends the scan, and not the program", async (t) => {
  const { scan } = setUp(t);
  const temporary = useOwnTemporary(t);
  const hasJournal = () =>
    readdirSync(temporary).some((name) => existsSync(join(temporary, name, "0.jsonl")));
  // If the journal never comes, nothing else would end the process.
  const controller = new AbortController();
  onCleanup(t, () => controller.abort());
  // The time of the watchdog stands still until the process has started, however long that takes.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const behavior = { journalAs: "directory", hang: true } as const;
  const options = { idleTimeoutMs: 300, pollIntervalMs: 50, signal: controller.signal };
  await Promise.all([
    assert.rejects(scanWithFake(t, scan, behavior, options), { code: "EISDIR" }),
    waitUntil("the journal is there", hasJournal).then(() => t.mock.timers.tick(1000)),
  ]);
});

test("a process that ends in several ways at once is judged by the most important one", () => {
  const cases = [
    // [exit code, signal, aborted, timed out, meaning]
    [null, "SIGKILL", true, true, "interrupted"],
    [0, null, true, false, "interrupted"],
    [null, "SIGTERM", false, true, "interrupted"],
    [0, null, false, true, "report"],
    [0, null, false, false, "report"],
    [null, "SIGKILL", false, true, "timeout"],
    [1, null, false, true, "timeout"],
    [null, "SIGKILL", false, false, "crash"],
    [CRASH, null, false, false, "crash"],
    [1, null, false, false, "failure"],
  ] as const;
  for (const [code, name, isAborted, hasTimedOut, meaning] of cases) {
    const label = `${code} ${name} ${isAborted} ${hasTimedOut}`;
    assert.equal(classifyExit({ code, name }, isAborted, hasTimedOut), meaning, label);
  }
});

test("the watchdog waits for the limit that applies, and starts again after progress", (t) => {
  const directory = createTempDirectory(t);
  const started = entryFor("a.ts");
  const finished = `${started}\n`;
  const start = (name: string, fileTimeoutMs: number, idleTimeoutMs: number) => {
    const journal = join(directory, name);
    const findStall = createWatchdog(journal, {
      fileTimeoutMs,
      idleTimeoutMs,
      pollIntervalMs: 100,
    });
    return {
      write: (content: string) => appendFileSync(journal, content),
      /** The number of calls until it gives up, and the file to blame. */
      run() {
        for (let calls = 1; calls < 50; calls++) {
          const stall = findStall();
          if (stall) return [calls, stall.file?.path];
        }
        return [];
      },
      isQuietFor: (calls: number) => Array.from({ length: calls }, findStall).every((s) => !s),
    };
  };

  assert.deepEqual(start("no journal", 200, 400).run(), [4, undefined]);
  // The first call after a write sees that the journal has grown.
  for (const [content, fileTimeoutMs, idleTimeoutMs, expected] of [
    [started, 200, 400, [3, "a.ts"]],
    [finished, 200, 400, [5, undefined]],
    [started, 400, 200, [5, "a.ts"]],
    [finished, 400, 200, [3, undefined]],
    [started, 300, 300, [4, "a.ts"]],
  ] as const) {
    const watchdog = start(`${content.length} ${fileTimeoutMs}`, fileTimeoutMs, idleTimeoutMs);
    watchdog.write(content);
    assert.deepEqual(watchdog.run(), expected);
  }

  const watchdog = start("progress", 400, 200);
  watchdog.write(started);
  assert.ok(watchdog.isQuietFor(4), "it has looked up the file by now");
  watchdog.write("\n");
  assert.deepEqual(watchdog.run(), [3, undefined], "the file is finished and not to blame");
});

test("heartbeats keep a long phase without files alive, and are no entries", (t) => {
  const location = join(createTempDirectory(t), "journal");
  const { indexer, heartbeat, close } = withJournal({ version: "1", index: () => ({}) }, location);
  onCleanup(t, close);
  indexer.index(file("a.ts"));
  let now = 5000;
  t.mock.method(performance, "now", () => now);
  const findStall = createWatchdog(location, {
    fileTimeoutMs: 1000,
    idleTimeoutMs: 3000,
    pollIntervalMs: 1000,
  });
  for (let second = 0; second < 20; second++) {
    for (let i = 0; i < 100; i++) heartbeat();
    assert.equal(findStall(), undefined);
    now += 1000;
  }
  const lines = readFileSync(location, "utf8").split("\n");
  assert.equal(lines.length, 1 + 20 + 1, "one a second, however often it is called");
  assert.deepEqual(readJournal(location), { finished: [entry("a.ts")] });
  assert.deepEqual([findStall(), findStall()], [undefined, undefined]);
  assert.deepEqual(findStall(), { file: undefined, limitMs: 3000 }, "without them it is over");
});

test("on Windows, Ctrl+C in the child is not a crash", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows only");
  const { scan, errors } = setUp(t);
  const scanning = scanWithFake(t, scan, { entry: entryFor("a.ts"), code: 0xc000013a });
  await assert.rejects(scanning, InterruptedError);
  assert.deepEqual(errors(), []);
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
