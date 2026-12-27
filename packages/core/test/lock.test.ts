import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { lockIndex } from "../src/db/lock.ts";
import {
  Database,
  IndexBusyError,
  locateIndex,
  openExistingIndex,
  openRepoRoot,
  updateIndex,
} from "../src/index.ts";
import {
  createLinks,
  createRepo,
  createTempDirectory,
  onCleanup,
  openPipe,
  writeRepoFile,
} from "./helpers.ts";

const LOCK = pathToFileURL(join(import.meta.dirname, "../src/db/lock.ts")).href;

/** Another process that has the lock until it is killed. */
async function lockElsewhere(t: TestContext, location: string) {
  const script = `import { lockIndex } from ${JSON.stringify(LOCK)};
    lockIndex(${JSON.stringify(location)});
    console.log("locked");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  await once(child.stdout, "data");
  return async () => {
    child.kill("SIGKILL");
    await once(child, "close");
  };
}

test("only one has the lock, and a process that is killed gives it back", async (t) => {
  const location = join(createTempDirectory(t), "index.db");
  const unlock = lockIndex(location);
  assert.throws(() => lockIndex(location), IndexBusyError);
  assert.doesNotThrow(() => lockIndex(`${location}2`)(), "another index has a lock of its own");
  unlock();
  const kill = await lockElsewhere(t, location);
  assert.throws(() => lockIndex(location), IndexBusyError);
  await kill();
  lockIndex(location)();
  assert.equal(statSync(`${location}-lock`).size, 0, "nothing is ever written to it");
});

test("SQLite does not get to recover what someone else has put there", async (t) => {
  const repo = createRepo(t, { "a.ts": "export {};\n" });
  const update = () =>
    updateIndex({
      root: openRepoRoot(repo),
      signal: AbortSignal.timeout(30_000),
      log: assert.fail,
    });
  await update();
  for (const [name, message] of [
    ["-lock", /index\.db-lock is not from this program/],
    ["-lock-journal", undefined],
    ["-lock-wal", undefined],
    ["-journal", undefined],
  ] as const) {
    const path = join(repo, `.repo-intel/index.db${name}`);
    writeRepoFile(repo, `.repo-intel/index.db${name}`, "x");
    // oxlint-disable-next-line no-await-in-loop -- They share the index.
    if (message) await assert.rejects(update(), message);
    rmSync(path, { force: true });
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await update();
  }
});

test("goes on after a process that was killed while it made the index", async (t) => {
  const repo = createRepo(t, { "a.ts": "export {};\n" });
  const directory = createTempDirectory(t);
  const db = new Database(join(directory, "x.db"));
  onCleanup(t, () => db.close());
  // Both moments: before the first page is written, and when the second transaction is on its way.
  for (const first of ["", "PRAGMA user_version = 0; CREATE TABLE x (y); DROP TABLE x;"]) {
    db.exec(`${first} BEGIN IMMEDIATE; CREATE TABLE t (x)`);
    for (const suffix of ["", "-journal"]) {
      const content = readFileSync(join(directory, `x.db${suffix}`));
      writeRepoFile(repo, `.repo-intel/index.db${suffix}`, content);
    }
    db.exec("ROLLBACK");
    assert.ok(statSync(join(repo, ".repo-intel/index.db-journal")).size > 0);
    const root = openRepoRoot(repo);
    const signal = AbortSignal.timeout(30_000);
    // oxlint-disable-next-line no-await-in-loop -- They share the place.
    assert.equal((await updateIndex({ root, signal, log: assert.fail })).scan.indexed, 1);
    rmSync(join(repo, ".repo-intel"), { recursive: true });
  }
});

/** A database that was interrupted, with a journal that names another file, as for a transaction in several. */
function createHotJournal(
  t: TestContext,
  otherFile: string,
): { database: Buffer; journal: Buffer } {
  const path = join(createTempDirectory(t), "x.db");
  const db = new Database(path);
  db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1); BEGIN IMMEDIATE; UPDATE t SET x = 2");
  const database = readFileSync(path);
  const magic = Buffer.from("d9d505f920a163d7", "hex");
  const pages = readFileSync(`${path}-journal`);
  magic.copy(pages);
  db.exec("ROLLBACK");
  db.close();
  const name = Buffer.from(otherFile);
  const numbers = Buffer.alloc(12);
  numbers.writeUInt32BE(0x40000000 / 4096 + 1);
  numbers.writeUInt32BE(name.length, 4);
  numbers.writeUInt32BE(
    name.reduce((sum, byte) => sum + byte, 0),
    8,
  );
  const journal = [pages, numbers.subarray(0, 4), name, numbers.subarray(4), magic];
  return { database, journal: Buffer.concat(journal) };
}

test(
  "a journal that comes with a repository does not lead SQLite anywhere",
  { skip: process.platform !== "win32" && "Windows only" },
  async (t) => {
    // SQLite only follows names with such an end.
    const pipe = openPipe(t, "-mjABCDEF9AB");
    const { database, journal } = createHotJournal(t, pipe.path.replaceAll("/", "\\"));
    const plain = createTempDirectory(t);
    writeRepoFile(plain, "x.db", database);
    writeRepoFile(plain, "x.db-journal", journal);
    const db = new Database(join(plain, "x.db"));
    db.prepare("SELECT * FROM t").all();
    db.close();
    assert.notEqual(await pipe.countVisits(), 0, "this is what SQLite does");

    for (const [name, content] of [
      ["index.db", database],
      ["index.db-lock", database],
      ["index.db-lock", ""],
    ] as const) {
      const repo = createRepo(t, { "a.ts": "export {};\n" });
      const root = openRepoRoot(repo);
      const signal = AbortSignal.timeout(30_000);
      writeRepoFile(repo, `.repo-intel/${name}`, content);
      writeRepoFile(repo, `.repo-intel/${name}-journal`, journal);
      const update = updateIndex({ root, signal, log: assert.fail });
      // oxlint-disable-next-line no-await-in-loop -- They share the pipe.
      if (content !== "") await assert.rejects(update, /not from this program/);
      // oxlint-disable-next-line no-await-in-loop -- As above.
      else assert.equal((await update).scan.indexed, 1);
      if (name === "index.db") assert.throws(() => openExistingIndex(locateIndex(root, undefined)));
      // oxlint-disable-next-line no-await-in-loop -- As above.
      assert.equal(await pipe.countVisits(), 0, `${name}, ${content.length} bytes`);
    }
  },
);

test("a link to the index has the same lock, and a repository that is gone stays away", async (t) => {
  const repo = createRepo(t, { "a.ts": "export {};\n" });
  const directory = createTempDirectory(t);
  const root = openRepoRoot(repo);
  const real = join(directory, "real.db");
  const update = (dbPath: string) =>
    updateIndex({ root, dbPath, signal: AbortSignal.timeout(30_000), log: assert.fail });
  await update(real);
  const place = join(repo, "db/index.db");
  await update(place);
  const canLink = createLinks(directory, { "link.db": "real.db", "nowhere.db": "missing.db" });
  if (canLink) {
    const unlock = lockIndex(real);
    await assert.rejects(update(join(directory, "link.db")), IndexBusyError);
    unlock();
    await update(join(directory, "link.db"));
    assert.ok(!existsSync(join(directory, "link.db-lock")));
    await assert.rejects(update(join(directory, "nowhere.db")), /is a link that leads nowhere/);
  }
  rmSync(repo, { recursive: true });
  await assert.rejects(update(place), /Path does not exist/);
  assert.ok(!existsSync(repo));
});

test("an update does not start while another one runs, and leaves the index alone", async (t) => {
  const repo = createRepo(t, { "a.ts": "export {};\n" });
  const root = openRepoRoot(repo);
  const update = () =>
    updateIndex({ root, signal: new AbortController().signal, log: assert.fail });
  const both = await Promise.allSettled([update(), update()]);
  assert.deepEqual(both.map(({ status }) => status).toSorted(), ["fulfilled", "rejected"]);
  const refused = both.find((outcome) => outcome.status === "rejected");
  assert.ok(refused?.reason instanceof IndexBusyError);

  const location = join(repo, "other.db");
  const kill = await lockElsewhere(t, location);
  const elsewhere = () =>
    updateIndex({ root, dbPath: location, signal: AbortSignal.timeout(30_000), log: assert.fail });
  await assert.rejects(elsewhere(), IndexBusyError);
  assert.equal(existsSync(location), false);
  await kill();
  assert.equal((await elsewhere()).scan.indexed, 1);
});
