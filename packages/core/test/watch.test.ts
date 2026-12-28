import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { lockIndex } from "../src/db/lock.ts";
import { PROJECT_CONFIG } from "../src/fs/config.ts";
import {
  locateIndex,
  openExistingIndex,
  openRepoRoot,
  watchIndex,
  type Embedder,
  type IndexResult,
  type WatchIndexOptions,
} from "../src/index.ts";
import {
  createFakeEmbedder,
  createRepo,
  createTempDirectory,
  onCleanup,
  writeRepoFile,
} from "./helpers.ts";
import { SIGNAL_TEST, waitUntil } from "./processes.ts";

/** Long enough for an update that should not come: what is seen starts one after 0.2 s. */
const SILENCE_MS = 1200;

interface Watched {
  repo: string;
  updates: IndexResult[];
  logged: string[];
  /** The files in the index. */
  files(): string[];
  /** Waits until the index has exactly these files. */
  waitForFiles(...paths: string[]): Promise<void>;
  /** Waits until nothing is going on any more. */
  rest(): Promise<void>;
  stop(): Promise<void>;
  /** Settles when watching ends. */
  ended: Promise<void>;
}

/** Watches a repository until the test ends. */
async function startWatching(
  t: TestContext,
  repo: string,
  options: Partial<WatchIndexOptions> = {},
): Promise<Watched> {
  const controller = new AbortController();
  const root = openRepoRoot(repo);
  const updates: IndexResult[] = [];
  const logged: string[] = [];
  const ended = watchIndex({
    root,
    signal: controller.signal,
    log: (message) => logged.push(message),
    ...options,
    onUpdate(result) {
      updates.push(result);
      options.onUpdate?.(result);
    },
  });
  // Whoever is interested waits for it.
  ended.catch(() => {});
  const stop = (): Promise<void> => {
    controller.abort();
    return ended;
  };
  onCleanup(t, () => stop().catch(() => {}));
  const files = (): string[] => {
    const location = locateIndex(root, options.dbPath);
    if (!existsSync(location)) return [];
    const { db } = openExistingIndex(location, { vectorExtension: false });
    try {
      const rows = db.prepare("SELECT path FROM files ORDER BY path").all();
      return rows.map((row) => String(row["path"]));
    } finally {
      db.close();
    }
  };
  const rest = async (): Promise<void> => {
    let count;
    const startedAt = performance.now();
    do {
      assert.ok(performance.now() - startedAt < 20_000, "it never comes to rest");
      count = updates.length;
      // oxlint-disable-next-line no-await-in-loop -- This is what waits.
      await sleep(SILENCE_MS);
    } while (updates.length > count);
  };
  await waitUntil("it watches", () => logged.some((line) => line.startsWith("Watching ")));
  return {
    repo,
    updates,
    logged,
    files,
    rest,
    stop,
    ended,
    waitForFiles: (...paths) =>
      waitUntil(`${paths.join(", ")} are indexed`, () => files().join() === paths.join()),
  };
}

/**
 * Notes what the system reports to every watcher that is created from now on, before that watcher reacts to it.
 * It listens to the same watchers, because another one would make libuv start its stream of macOS again.
 */
function recordEvents(t: TestContext): { note(text: string): void; list(): string } {
  const { watch } = fs;
  const lines: string[] = [];
  const startedAt = performance.now();
  const note = (text: string): void => {
    lines.push(`  ${Math.round(performance.now() - startedAt)} ms: ${text}`);
  };
  let root: string | undefined;
  const mocked = t.mock.method(fs, "watch", (path: string, options: { recursive: boolean }) => {
    const inRepo = relative((root ??= path), path);
    const watcher = watch(path, options);
    watcher.on("change", (type, name) => {
      note(`${type} ${name === null ? "without a name" : join(inRepo, String(name))}`);
    });
    watcher.on("error", (error) => note(`error in "${inRepo}": ${error.message}`));
    return watcher;
  });
  // `tree-watcher.ts` imports it by name.
  syncBuiltinESMExports();
  onCleanup(t, () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return { note, list: () => lines.join("\n") };
}

const SOURCE = "export const x = 1;\n";

test("keeps the index up to date with whatever happens to files and directories", async (t) => {
  const repo = createRepo(t, { "a.ts": SOURCE, "src/b.ts": 'import "./gone.ts";\n' });
  const { waitForFiles, updates, logged, stop } = await startWatching(t, repo);
  assert.equal(updates[0]?.scan.added, 2);

  writeRepoFile(repo, "src/new/deep/c.ts", SOURCE);
  await waitForFiles("a.ts", "src/b.ts", "src/new/deep/c.ts");
  // Also in a directory that did not exist when it started.
  writeRepoFile(repo, "src/new/deep/d.ts", SOURCE);
  await waitForFiles("a.ts", "src/b.ts", "src/new/deep/c.ts", "src/new/deep/d.ts");
  renameSync(join(repo, "src/new"), join(repo, "src/old"));
  await waitForFiles("a.ts", "src/b.ts", "src/old/deep/c.ts", "src/old/deep/d.ts");
  rmSync(join(repo, "src/old"), { recursive: true });
  await waitForFiles("a.ts", "src/b.ts");

  const changed = () => updates.reduce((sum, { scan }) => sum + scan.changed, 0);
  appendFileSync(join(repo, "a.ts"), "export const y = 2;\n");
  await waitUntil("the edit is indexed", () => changed() === 1);
  await stop();
  assert.equal(logged.length, 1, logged.join("\n"));
});

test("a change of what is ignored counts at once, in both directions", async (t) => {
  const repo = createRepo(t, { "a.ts": SOURCE, "gen/b.ts": SOURCE, ".gitignore": "gen/\n" });
  const { waitForFiles, logged } = await startWatching(t, repo);
  await waitForFiles("a.ts");
  writeRepoFile(repo, ".gitignore", "\n");
  await waitForFiles("a.ts", "gen/b.ts");
  writeRepoFile(repo, "gen/c.ts", SOURCE);
  await waitForFiles("a.ts", "gen/b.ts", "gen/c.ts");
  writeRepoFile(repo, PROJECT_CONFIG, '{ "exclude": ["b.ts"] }');
  await waitForFiles("a.ts", "gen/c.ts");

  // Half of a configuration, while someone writes it: the index stays, and the next change helps.
  writeRepoFile(repo, PROJECT_CONFIG, '{ "exclude": [');
  await waitUntil("the mistake is told", () => logged.length === 2);
  assert.equal(logged[1], "The index was not updated: repo-intel.json is not valid JSON");
  await waitForFiles("a.ts", "gen/c.ts");
  rmSync(join(repo, PROJECT_CONFIG));
  await waitForFiles("a.ts", "gen/b.ts", "gen/c.ts");
});

test("does not react to what makes no difference, least of all to itself", async (t) => {
  const repo = createRepo(t, {
    "a.ts": SOURCE,
    "README.md": "# x\n",
    "types.d.ts": "export {};\n",
    ".gitignore": "build/\n*.gen.ts\n",
    "build/x.ts": SOURCE,
    "x.gen.ts": SOURCE,
    "node_modules/x/index.js": SOURCE,
    ".git/HEAD": "",
  });
  // The index and the temporary files in the repository are the worst case.
  mkdirSync(join(repo, "tmp"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) {
    const before = process.env[name];
    process.env[name] = join(repo, "tmp");
    onCleanup(t, () => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const dbPath = join(repo, "tmp/index");
  const events = recordEvents(t);
  const { rest, updates, files, stop } = await startWatching(t, repo, {
    dbPath,
    onUpdate: () => events.note("(an update is done)"),
  });
  await rest();
  const before = updates.length;
  assert.ok(before <= 3, `${before} updates for nothing:\n${events.list()}`);

  const tooMany = (): string =>
    `${updates.length - before} updates too many, after these events:\n${events.list()}`;

  events.note("(files that are left out change)");
  writeRepoFile(repo, ".git/index", "x");
  writeRepoFile(repo, ".repo-intel/x.ts", "x");
  writeRepoFile(repo, "node_modules/y/index.js", SOURCE);
  writeRepoFile(repo, "dist/index.js", SOURCE);
  writeRepoFile(repo, "build/deep/y.ts", SOURCE);
  writeRepoFile(repo, "x.gen.ts", "export const y = 2;\n");
  writeRepoFile(repo, ".env", "SECRET=1\n");
  await rest();
  // Two directories are new, `.repo-intel` and `dist`, but both are never indexed.
  assert.equal(updates.length, before, tooMany());

  // Of these it only matters that they exist.
  events.note("(files that are not indexed change)");
  appendFileSync(join(repo, "README.md"), "text\n");
  appendFileSync(join(repo, "types.d.ts"), "// comment\n");
  await rest();
  // FSEvents can still say `Created` when a file is written to later, and libuv (`fsevents.c`) makes a `rename` of
  // that. This is how a new file looks, so macOS may have one update that finds nothing.
  if (process.platform === "darwin") assert.ok(updates.length <= before + 1, tooMany());
  else assert.equal(updates.length, before, tooMany());

  // A name that only starts like that of the index is something else.
  const quiet = updates.length;
  writeRepoFile(repo, "tmp/index.ts", SOURCE);
  // Not with `files()`: if it reads when the update is over, its read-only connection leaves `-shm` and `-wal` behind.
  await waitUntil("an update finds it", () =>
    updates.slice(quiet).some(({ scan }) => scan.added === 1),
  );
  await rest();
  await stop();
  assert.deepEqual(readdirSync(join(repo, "tmp")).toSorted(), ["index", "index-lock", "index.ts"]);
  assert.ok(files().includes("tmp/index.ts"));
});

test("a storm of changes is one update, and one without an end does not stop them", async (t) => {
  const repo = createRepo(t, { "a.ts": SOURCE });
  const { rest, updates, files } = await startWatching(t, repo);
  await rest();
  const before = updates.length;
  for (let i = 0; i < 300; i++) writeRepoFile(repo, `many/f${i}.ts`, SOURCE);
  await waitUntil("all are indexed", () => files().length === 301);
  await rest();
  assert.ok(updates.length - before <= 3, `${updates.length - before} updates`);

  const startedAt = performance.now();
  let i = 0;
  const timer = setInterval(() => writeRepoFile(repo, "busy.ts", `export const x = ${i++};\n`), 50);
  onCleanup(t, () => clearInterval(timer));
  await waitUntil("the file is indexed", () => files().includes("busy.ts"));
  assert.ok(performance.now() - startedAt < 10_000);
});

test("does not update the index next to another program", async (t) => {
  const repo = createRepo(t, { "a.ts": SOURCE });
  const { rest, updates, logged, files } = await startWatching(t, repo);
  await rest();
  const before = updates.length;
  const unlock = lockIndex(join(repo, ".repo-intel/index.db"));
  writeRepoFile(repo, "b.ts", SOURCE);
  await waitUntil("it waits", () => logged.length === 2);
  assert.match(logged[1] ?? "", /^Another program is updating the index\. Waiting/);
  await sleep(SILENCE_MS);
  assert.deepEqual([updates.length, files(), logged.length], [before, ["a.ts"], 2]);
  unlock();
  await waitUntil("it goes on", () => files().length === 2);
});

test("embeds what is new, but new code comes first", async (t) => {
  const repo = createRepo(t, {});
  for (let i = 0; i < 40; i++) writeRepoFile(repo, `f${i}.ts`, `export const x${i} = ${i};\n`);
  const fake = createFakeEmbedder();
  let isHeld = true;
  const slow: Embedder = {
    ...fake,
    async embed(texts) {
      if (isHeld) await sleep(100);
      return fake.embed(texts);
    },
  };
  const { updates, files } = await startWatching(t, repo, {
    loadEmbedder: async () => slow,
    batchSize: 1,
  });
  assert.equal(updates[0]?.embed, null, "the files are indexed before any of them is embedded");
  await waitUntil("it embeds", () => fake.inputs.length > 1);
  writeRepoFile(repo, "urgent.ts", SOURCE);
  await waitUntil("the new file is indexed", () => files().includes("urgent.ts"));
  assert.ok(fake.inputs.length < 40, `${fake.inputs.length} were embedded before it`);
  assert.ok((updates[1]?.embed?.pending ?? 0) > 0);
  isHeld = false;
  await waitUntil("all is embedded", () => updates.at(-1)?.embed?.pending === 0);
  assert.equal(fake.inputs.length, 41, "nothing was embedded twice");
});

test("without a model it goes on, and does not ask for it again", async (t) => {
  const repo = createRepo(t, { "a.ts": SOURCE });
  let loads = 0;
  const loadEmbedder = async (): Promise<Embedder> => {
    loads++;
    throw new Error("no model");
  };
  const { waitForFiles, logged } = await startWatching(t, repo, { loadEmbedder });
  await waitUntil("it says so", () => logged.length === 3);
  writeRepoFile(repo, "b.ts", SOURCE);
  await waitForFiles("a.ts", "b.ts");
  await sleep(300);
  assert.equal(loads, 1);
  assert.deepEqual(logged.slice(1), [
    "Not all chunks have been embedded: no model",
    "Going on without embedding anything, until this is started again",
  ]);
});

test("ends with an error if it cannot start, or if the repository is gone", async (t) => {
  const wrong = createRepo(t, { "a.ts": SOURCE, [PROJECT_CONFIG]: "[]" });
  const options = { log: assert.fail, onUpdate: () => assert.fail() };
  await assert.rejects(
    watchIndex({ root: openRepoRoot(wrong), signal: AbortSignal.timeout(30_000), ...options }),
    /repo-intel\.json: Invalid input/,
  );

  const repo = createRepo(t, { "a.ts": SOURCE });
  // The place of the index is no reason to create it again.
  const dbPath = join(repo, "var/index.db");
  const { ended, rest } = await startWatching(t, repo, { dbPath });
  await rest();
  rmSync(repo, { recursive: true, force: true, maxRetries: 5 });
  await assert.rejects(ended, /does not exist any more/);
  assert.equal(existsSync(repo), false, "it was not created again");
});

test("goes on in a directory that has replaced another one", async (t) => {
  const repo = createRepo(t, { "src/a.ts": SOURCE, "next/a.ts": SOURCE, "z.ts": SOURCE });
  const { rest, waitForFiles } = await startWatching(t, repo);
  await rest();
  // At once, so that nobody has the time to notice each step.
  renameSync(join(repo, "src"), join(repo, "old"));
  renameSync(join(repo, "next"), join(repo, "src"));
  await waitForFiles("old/a.ts", "src/a.ts", "z.ts");
  await rest();
  writeRepoFile(repo, "src/b.ts", SOURCE);
  await waitForFiles("old/a.ts", "src/a.ts", "src/b.ts", "z.ts");

  // The new one can get the number of the old one.
  for (const name of ["c.ts", "d.ts", "e.ts"]) {
    rmSync(join(repo, "src"), { recursive: true });
    writeRepoFile(repo, `src/deep/${name}`, SOURCE);
    // oxlint-disable-next-line no-await-in-loop -- One after the other.
    await waitForFiles("old/a.ts", `src/deep/${name}`, "z.ts");
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await rest();
    writeRepoFile(repo, "src/deep/x.ts", SOURCE);
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await waitForFiles("old/a.ts", `src/deep/${name}`, "src/deep/x.ts", "z.ts");
  }
});

test("notices that the repository itself was replaced", async (t) => {
  const repo = createRepo(t, { "a.ts": SOURCE });
  const other = createRepo(t, { "b.ts": SOURCE });
  const { rest, waitForFiles } = await startWatching(t, repo);
  await rest();
  renameSync(repo, join(repo, "../old"));
  renameSync(other, repo);
  await waitForFiles("b.ts");
  await rest();
  writeRepoFile(repo, "src/c.ts", SOURCE);
  await waitForFiles("b.ts", "src/c.ts");
});

test("a scan that someone else has ended is tried again", { ...SIGNAL_TEST }, async (t) => {
  const repo = createRepo(t, { "a.ts": SOURCE });
  const { rest, logged, waitForFiles } = await startWatching(t, repo);
  await rest();
  for (let i = 0; i < 1500; i++) writeRepoFile(repo, `f${String(i).padStart(4, "0")}.ts`, SOURCE);
  const scanner = await waitForScanner();
  process.kill(scanner, "SIGTERM");
  await waitUntil("it says so", () => logged.length === 2);
  assert.match(logged[1] ?? "", /^The index was not updated: Interrupted/);
  const all = Array.from({ length: 1500 }, (_, i) => `f${String(i).padStart(4, "0")}.ts`);
  await waitForFiles("a.ts", ...all);
});

test(
  "ends with an error if nobody may look at the repository any more",
  { skip: (process.platform === "win32" || process.getuid?.() === 0) && "Needs modes of files" },
  async (t) => {
    const repo = createRepo(t, { "a.ts": SOURCE });
    const { ended, rest } = await startWatching(t, repo);
    await rest();
    chmodSync(join(repo, ".."), 0);
    onCleanup(t, () => chmodSync(join(repo, ".."), 0o700));
    await assert.rejects(ended, /does not exist any more/);
  },
);

async function waitForScanner(): Promise<number> {
  let found = "";
  await waitUntil("it scans", () => {
    found = spawnSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" }).stdout.trim();
    return found !== "";
  });
  return Number(found.split("\n")[0]);
}

/** A handle is gone a moment after it was closed. */
const waitUntilClosed = (when: string): Promise<void> =>
  waitUntil(
    `nothing is open ${when}`,
    () => !process.getActiveResourcesInfo().some((name) => /FSEvent|Process/.test(name)),
  );

test("leaves nothing open, whenever it is stopped", async (t) => {
  await waitUntilClosed("before");
  const listeners = process.listenerCount("exit");
  for (const delayMs of [0, 100, 400, 1500]) {
    const repo = createRepo(t, { "a.ts": SOURCE, "src/b.ts": SOURCE });
    const controller = new AbortController();
    const ended = watchIndex({
      root: openRepoRoot(repo),
      signal: controller.signal,
      log: () => {},
      onUpdate: () => {},
    });
    // oxlint-disable-next-line no-await-in-loop -- One after the other, to see what each one leaves.
    await sleep(delayMs);
    const startedAt = performance.now();
    controller.abort();
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await ended;
    assert.ok(performance.now() - startedAt < 5000);
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await waitUntilClosed(`after ${delayMs} ms`);
    // On Windows, a directory that is still watched, or a file that is open, would fail here.
    rmSync(repo, { recursive: true });
  }
  assert.equal(process.listenerCount("exit"), listeners);
});

test("does not watch what a link leads to", async (t) => {
  const outside = createTempDirectory(t);
  writeFileSync(join(outside, "x.ts"), SOURCE);
  const repo = createRepo(t, { "a.ts": SOURCE, "lib/b.ts": 'import "../link/x.ts";\n' });
  symlinkSync(outside, join(repo, "link"), "junction");
  const { rest, updates, waitForFiles } = await startWatching(t, repo);
  symlinkSync(outside, join(repo, "lib/later"), "junction");
  await rest();
  const before = updates.length;
  writeFileSync(join(outside, "y.ts"), SOURCE);
  writeFileSync(join(outside, "x.ts"), "export const changed = 1;\n");
  await rest();
  assert.equal(updates.length, before);

  assertNotWatched(repo, outside);

  // Something that is known already turns into a link.
  mkdirSync(join(outside, "deep"));
  writeRepoFile(repo, "data", "x");
  writeRepoFile(repo, "inside/deep/c.ts", SOURCE);
  await rest();
  rmSync(join(repo, "data"));
  symlinkSync(outside, join(repo, "data"), "junction");
  rmSync(join(repo, "inside"), { recursive: true });
  symlinkSync(outside, join(repo, "inside"), "junction");
  await rest();
  assertNotWatched(repo, outside);
  assertNotWatched(repo, join(outside, "deep"));
  const quiet = updates.length;
  writeFileSync(join(outside, "deep/z.ts"), SOURCE);
  await rest();
  assert.equal(updates.length, quiet);
  rmSync(join(repo, "data"));
  rmSync(join(repo, "inside"));
  await rest();

  // A link that comes or goes can still decide where an import leads.
  rmSync(join(repo, "lib/later"));
  symlinkSync(join(repo, "lib"), join(repo, "inner"), "junction");
  await waitUntil("it was noticed", () => updates.length > quiet);
  await waitForFiles("a.ts", "lib/b.ts");
});

/** Linux says which directories this process watches. */
function assertNotWatched(repo: string, outside: string): void {
  if (process.platform !== "linux") return;
  const watched = new Set<number>();
  for (const descriptor of readdirSync("/proc/self/fdinfo")) {
    let info = "";
    try {
      info = readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8");
    } catch {
      // The one that was used to list them.
    }
    for (const [, inode = ""] of info.matchAll(/^inotify .*\bino:([0-9a-f]+)/gm)) {
      watched.add(Number.parseInt(inode, 16));
    }
  }
  assert.ok(watched.has(statSync(join(repo, "lib")).ino), "this is how a watch looks");
  assert.ok(!watched.has(statSync(outside).ino), outside);
}

test(
  "a directory that nobody may read does not end it",
  { skip: (process.platform === "win32" || process.getuid?.() === 0) && "Needs modes of files" },
  async (t) => {
    const repo = createRepo(t, { "a.ts": SOURCE, "secret/x.ts": SOURCE });
    writeRepoFile(repo, "listed/deep/y.ts", SOURCE);
    chmodSync(join(repo, "secret"), 0);
    // Its names can be read, but nothing about them.
    chmodSync(join(repo, "listed"), 0o444);
    onCleanup(t, () => {
      for (const name of ["secret", "listed", "later"]) chmodSync(join(repo, name), 0o700);
    });
    const { waitForFiles } = await startWatching(t, repo);
    mkdirSync(join(repo, "later"), { mode: 0 });
    writeRepoFile(repo, "b.ts", SOURCE);
    await waitForFiles("a.ts", "b.ts");
  },
);
