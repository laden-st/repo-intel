import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  createCoreIndexer,
  getIndexStatus,
  openDatabase,
  openIndexReader,
  openRepoRoot,
  scanRepo,
} from "../src/index.ts";
import { withSnapshot } from "../src/db/transaction.ts";
import { createRepo, createTempDirectory, onCleanup, writeRepoFile } from "./helpers.ts";

/** An index of a repository with one file, and a function that adds files to both. */
function setUp(t: TestContext) {
  const repo = createRepo(t, { "a.ts": "export const a = 1;\n" });
  const root = openRepoRoot(repo);
  const scanInto = (location: string): void => {
    const { db } = openDatabase(location);
    scanRepo({ db, root, indexer: createCoreIndexer(db, root) });
    db.close();
  };
  const directory = createTempDirectory(t);
  const location = join(directory, "index.db");
  scanInto(location);
  const addFile = (path: string, into = location): void => {
    writeRepoFile(repo, path, "export {};\n");
    scanInto(into);
  };
  return { directory, location, addFile };
}

test("a reader sees what others write, but never in the middle of a read", (t) => {
  const { location, addFile } = setUp(t);
  const reader = openIndexReader(location);
  onCleanup(t, () => reader.close());
  const count = () => reader.read(({ db, vectors }) => getIndexStatus(db, vectors).files);
  assert.equal(count(), 1);

  reader.read(({ db, vectors }) => {
    const before = getIndexStatus(db, vectors);
    addFile("b.ts");
    assert.deepEqual(getIndexStatus(db, vectors), before);
    assert.equal(
      withSnapshot(db, () => getIndexStatus(db, vectors).files),
      1,
      "a snapshot in a snapshot is the same one",
    );
  });
  assert.equal(count(), 2);

  assert.throws(() => reader.read(() => Promise.resolve()), /synchronous/);
  assert.throws(() => reader.read(({ db }) => db.exec("DELETE FROM files")), /readonly database/);
  assert.equal(count(), 2, "an error does not leave the snapshot open");
});

test("reopening does not pull the connection away from work that is waiting", async (t) => {
  const { location } = setUp(t);
  const reader = openIndexReader(location);
  const { promise, resolve } = Promise.withResolvers<void>();
  const waiting = reader.use(async ({ db, vectors }) => {
    await promise;
    return { db, files: getIndexStatus(db, vectors).files };
  });
  reader.reopen();
  reader.read(({ db, vectors }) => assert.equal(getIndexStatus(db, vectors).files, 1));
  resolve();
  const { db, files } = await waiting;
  assert.equal(files, 1);
  assert.equal(db.isOpen, false, "the old connection is closed after its last use");

  reader.close();
  assert.throws(() => reader.read(({ db: closed }) => closed.prepare("SELECT 1")), /not open/);
});

test("another index in the same place is opened by itself", (t) => {
  const { directory, addFile } = setUp(t);
  const link = join(directory, "current");
  const other = join(directory, "other");
  mkdirSync(other);
  // Windows does not let an open database be deleted, so the way to it changes instead.
  symlinkSync(directory, link, "junction");
  const reader = openIndexReader(join(link, "index.db"));
  onCleanup(t, () => reader.close());
  const count = () => reader.read(({ db, vectors }) => getIndexStatus(db, vectors).files);
  assert.equal(count(), 1);
  addFile("b.ts", join(other, "index.db"));
  rmSync(link, { recursive: true });
  assert.equal(count(), 1, "nothing is there: the old one is still the best answer");
  symlinkSync(other, link, "junction");
  assert.equal(count(), 2);
});

test("a reader does not create an index", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  assert.throws(() => openIndexReader(location), /There is no index at/);
});
