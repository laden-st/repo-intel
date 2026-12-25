import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { SCHEMA_VERSION } from "../src/db/migrations.ts";
import { createTransactionBatch, withTransaction } from "../src/db/transaction.ts";
import { toVectorBlob, toVectorRowId } from "../src/db/vector.ts";
import { openDatabase, VectorStatusSchema, type Database } from "../src/index.ts";
import { createTempDirectory, onCleanup } from "./helpers.ts";

test("creates the schema once and keeps data when the file is reopened", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  const first = openDatabase(location);
  assert.equal(first.db.prepare("PRAGMA journal_mode").get()?.["journal_mode"], "wal");
  first.db.exec("CREATE TABLE marker (id INTEGER)");
  first.db.close();

  const second = openDatabase(location);
  onCleanup(t, () => second.db.close());
  assert.equal(second.db.prepare("PRAGMA user_version").get()?.["user_version"], SCHEMA_VERSION);
  assert.deepEqual(second.db.prepare("SELECT * FROM marker").all(), []);
});

test("refuses an index written by a newer version", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  const { db } = openDatabase(location);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  db.close();

  assert.throws(() => openDatabase(location), /newer than the supported version/);
});

test("refuses an index with an invalid version", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  const { db } = openDatabase(location);
  db.exec("PRAGMA user_version = -1");
  db.close();

  assert.throws(() => openDatabase(location), /version -1 is not valid/);
});

/** Takes a new index back to an earlier version of the schema. */
function downgrade(db: Database, version: 1 | 2): void {
  db.exec("DROP TABLE chunks_fts; DROP TABLE chunks; PRAGMA user_version = 2;");
  if (version === 2) return;
  db.exec(`
    DROP TABLE symbols; DROP TABLE imports; DROP TABLE exports; DROP TABLE index_state;
    PRAGMA user_version = 1;
  `);
}

test("upgrades a version 1 index and keeps its files", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  const { db: old } = openDatabase(location);
  downgrade(old, 1);
  old.exec(`
    INSERT INTO files VALUES (7, 'src/a.ts', 'typescript', 1, 1, 1, 1, 'hash', 1, 'old', NULL);
  `);
  old.close();

  const { db } = openDatabase(location);
  onCleanup(t, () => db.close());
  assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], SCHEMA_VERSION);
  assert.equal(db.prepare("SELECT path FROM files WHERE id = 7").get()?.["path"], "src/a.ts");
  assert.equal(db.prepare("SELECT count(*) AS n FROM symbols").get()?.["n"], 0);
});

test("upgrades a version 2 index without sqlite-vec and keeps its data", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  const { db: old } = openDatabase(location, { vectorExtension: false });
  downgrade(old, 2);
  old.exec(`
    INSERT INTO files VALUES (7, 'src/a.ts', 'typescript', 1, 1, 1, 1, 'hash', 1, '1', NULL);
    INSERT INTO symbols VALUES (3, 7, 'a', 'const', 1, NULL, 'const a', NULL, 1, 1, 1, 5);
    INSERT INTO index_state VALUES ('tree_state', 'x');
  `);
  old.close();

  const { db, vectors } = openDatabase(location, { vectorExtension: false });
  onCleanup(t, () => db.close());
  assert.equal(vectors.vectorMode, "unavailable");
  assert.equal(db.prepare("PRAGMA user_version").get()?.["user_version"], 3);
  assert.equal(db.prepare("SELECT name FROM symbols WHERE file_id = 7").get()?.["name"], "a");
  assert.equal(db.prepare("SELECT value FROM index_state").get()?.["value"], "x");
  assert.equal(db.prepare("SELECT count(*) AS n FROM chunks").get()?.["n"], 0);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'chunks_vec%'").all();
  assert.deepEqual(tables, []);
});

test("a stored import has a path exactly when it is resolved, and goes with its file", (t) => {
  const { db } = openDatabase(":memory:", { vectorExtension: false });
  onCleanup(t, () => db.close());
  db.exec("INSERT INTO files VALUES (1, 'a.ts', 'typescript', 1, 1, 1, 1, 'hash', 1, '1', NULL)");
  const insert = db.prepare(
    "INSERT INTO imports VALUES (NULL, 1, './b', 'static', 0, 0, ?, ?, '[]', 1, 1)",
  );
  assert.throws(() => insert.run(null, "resolved"), /CHECK constraint/);
  assert.throws(() => insert.run("b.ts", "external"), /CHECK constraint/);
  insert.run("b.ts", "resolved");

  db.exec("DELETE FROM files WHERE id = 1");
  assert.equal(db.prepare("SELECT count(*) AS n FROM imports").get()?.["n"], 0);
});

test("vector search works, including for slices of a larger tensor", (t) => {
  const { db, vectors } = openDatabase(":memory:");
  onCleanup(t, () => db.close());
  assert.equal(VectorStatusSchema.parse(vectors).vectorMode, "available");

  db.exec("CREATE VIRTUAL TABLE embeddings USING vec0(embedding float[2])");
  const batch = new Float32Array([1, 0, 0, 1]);
  const insert = db.prepare("INSERT INTO embeddings (rowid, embedding) VALUES (?, ?)");
  insert.run(toVectorRowId(1), toVectorBlob(batch.subarray(0, 2)));
  insert.run(toVectorRowId(2), toVectorBlob(batch.subarray(2, 4)));

  const nearest = db
    .prepare("SELECT rowid, distance FROM embeddings WHERE embedding MATCH ? AND k = 1")
    .get(toVectorBlob(new Float32Array([0, 1])));
  assert.deepEqual({ ...nearest }, { rowid: 2, distance: 0 });
});

test("a missing vector extension is reported and leaves the rest usable", (t) => {
  const broken = openDatabase(":memory:", { vectorExtension: "no-such-extension" });
  onCleanup(t, () => broken.db.close());
  assert.equal(broken.vectors.vectorMode, "unavailable");
  assert.match(broken.vectors.reason, /^sqlite-vec failed to load: .+/);
  const elsewhere = join(createTempDirectory(t), "vec0");
  const missing = openDatabase(":memory:", { vectorExtension: elsewhere });
  onCleanup(t, () => missing.db.close());
  assert.ok(missing.vectors.vectorMode === "unavailable");
  assert.ok(!missing.vectors.reason.includes(dirname(elsewhere)), "does not tell where it was");
  broken.db.exec("CREATE VIRTUAL TABLE search USING fts5(content)");
  assert.equal(broken.db.prepare("SELECT count(*) AS n FROM files").get()?.["n"], 0);

  const disabled = openDatabase(":memory:", { vectorExtension: false });
  onCleanup(t, () => disabled.db.close());
  assert.deepEqual(disabled.vectors, {
    vectorMode: "unavailable",
    reason: "Disabled by the caller",
  });
});

test("extensions cannot be loaded once the database is open", (t) => {
  const { db } = openDatabase(":memory:");
  onCleanup(t, () => db.close());
  assert.throws(() => db.loadExtension("anything"), /not allowed|not authorized/i);
});

test("withTransaction commits on return and rolls back on any failure", (t) => {
  const { db } = openDatabase(":memory:");
  onCleanup(t, () => db.close());
  db.exec("CREATE TABLE numbers (n INTEGER)");
  const insert = db.prepare("INSERT INTO numbers VALUES (?)");
  const count = () => db.prepare("SELECT count(*) AS n FROM numbers").get()?.["n"];

  assert.equal(
    withTransaction(db, () => insert.run(1).changes),
    1,
  );
  assert.equal(count(), 1);

  assert.throws(
    () =>
      withTransaction(db, () => {
        insert.run(2);
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.throws(
    () =>
      withTransaction(db, async () => {
        insert.run(3);
      }),
    /synchronous/,
  );
  assert.equal(count(), 1);
  assert.equal(db.isTransaction, false);
});

test("a transaction batch rejects an async unit before it can escape", async (t) => {
  const { db } = openDatabase(":memory:", { vectorExtension: false });
  onCleanup(t, () => db.close());
  db.exec("CREATE TABLE numbers (n INTEGER)");
  const batch = createTransactionBatch(db, 60_000);
  assert.throws(
    () =>
      batch.run(async () => {
        db.exec("INSERT INTO numbers VALUES (1)");
      }),
    /synchronous/,
  );
  batch.commit();
  assert.equal(db.prepare("SELECT count(*) AS n FROM numbers").get()?.["n"], 0);
});

test("a transaction batch undoes only the unit that failed and commits when it is due", (t) => {
  const { db } = openDatabase(":memory:", { vectorExtension: false });
  onCleanup(t, () => db.close());
  db.exec("CREATE TABLE numbers (n INTEGER)");
  const insert = db.prepare("INSERT INTO numbers VALUES (?)");
  const numbers = () =>
    db
      .prepare("SELECT n FROM numbers")
      .all()
      .map((row) => row["n"]);

  const patient = createTransactionBatch(db, 60_000);
  patient.commit();
  patient.run(() => insert.run(1));
  assert.throws(
    () =>
      patient.run(() => {
        insert.run(2);
        throw new Error("boom");
      }),
    /boom/,
  );
  patient.run(() => insert.run(3));
  patient.commitIfDue();
  assert.equal(db.isTransaction, true, "not due yet");
  patient.commit();
  assert.equal(db.isTransaction, false);
  assert.deepEqual(numbers(), [1, 3]);

  const eager = createTransactionBatch(db, 0);
  eager.run(() => insert.run(4));
  eager.commitIfDue();
  assert.equal(db.isTransaction, false);
  assert.deepEqual(numbers(), [1, 3, 4]);
});

test("a read-only connection neither creates, upgrades nor changes an index", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  assert.throws(() => openDatabase(location, { readOnly: true }), /unable to open/);
  assert.equal(existsSync(location), false);

  const writer = openDatabase(location);
  writer.db.exec("INSERT INTO index_state VALUES ('tree_state', 'x')");
  writer.db.close();
  const before = readFileSync(location);
  const { db, vectors } = openDatabase(location, { readOnly: true });
  onCleanup(t, () => db.close());
  assert.equal(vectors.vectorMode, "available");
  assert.equal(db.prepare("SELECT value FROM index_state").get()?.["value"], "x");
  assert.throws(() => db.exec("DELETE FROM index_state"), /readonly/);
  assert.deepEqual(readFileSync(location), before);
});

test("a read-only connection refuses another schema version instead of upgrading it", (t) => {
  for (const version of [1, 2] as const) {
    const location = join(createTempDirectory(t), "index.db");
    const { db } = openDatabase(location);
    downgrade(db, version);
    db.close();
    const open = () => openDatabase(location, { readOnly: true });
    assert.throws(open, new RegExp(`schema version ${version}, but 3 is needed`));
  }
});

test("the schema of an index cannot make a reader use tables with side effects", (t) => {
  const location = join(createTempDirectory(t), "index.db");
  const writer = openDatabase(location);
  writer.db.exec(`
    CREATE VIRTUAL TABLE hostile USING vec0(embedding float[1]);
    ALTER TABLE index_state RENAME TO real_state;
    CREATE VIEW index_state AS SELECT 'tree_state' AS key, rowid AS value FROM hostile;
  `);
  writer.db.close();
  const { db } = openDatabase(location, { readOnly: true });
  onCleanup(t, () => db.close());
  assert.throws(
    () => db.prepare("SELECT value FROM index_state").all(),
    /unsafe use of virtual table/,
  );
});
