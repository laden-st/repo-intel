import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { withTransaction } from "../src/db/transaction.ts";
import { resetVectorTable } from "../src/db/vector.ts";
import {
  createCoreIndexer,
  createTransformersEmbedder,
  embedPendingChunks,
  EmbedResultSchema,
  openDatabase,
  openRepoRoot,
  scanRepo,
  searchCode,
  type Database,
  type Embedder,
} from "../src/index.ts";
import { describeProgress } from "../src/scan/update.ts";
import {
  copyFixture,
  createFakeEmbedder,
  createRepo,
  createTempDirectory,
  indexRepo,
  onCleanup,
  writeRepoFile,
} from "./helpers.ts";

const FILES = {
  "a.ts":
    "export function alpha() {\n  return 'first';\n}\n\nexport function beta() {\n  return 'second';\n}\n",
  "b.ts": "export function gamma() {\n  return 'third';\n}\n",
};

const count = (db: Database, sql: string, ...values: (string | number)[]): number =>
  Number(Object.values(db.prepare(sql).get(...values) ?? {})[0]);

const statuses = (db: Database) =>
  db
    .prepare("SELECT name, embed_status FROM chunks ORDER BY name")
    .all()
    .map((row) => `${row["name"]} ${row["embed_status"]}`);

/** Every chunk has one row in each index, and no index has a row more. */
function assertInStep(db: Database, message: string): void {
  const chunks = count(db, "SELECT count(*) FROM chunks");
  assert.equal(count(db, "SELECT count(*) FROM chunks_fts"), chunks, `${message}: chunks_fts`);
  assert.equal(
    count(db, "SELECT count(*) FROM chunks_vec"),
    count(db, "SELECT count(*) FROM chunks WHERE embed_status = 'done'"),
    `${message}: chunks_vec`,
  );
  assert.equal(
    count(db, "SELECT count(*) FROM chunks_vec WHERE rowid NOT IN (SELECT id FROM chunks)"),
    0,
    `${message}: orphans in chunks_vec`,
  );
}

function indexWithVectors(t: TestContext, files: Record<string, string> = FILES) {
  const repo = createRepo(t, files);
  const indexed = indexRepo(t, repo, { withVectors: true });
  const embedder = createFakeEmbedder();
  const embed = (options: Partial<Parameters<typeof embedPendingChunks>[0]> = {}) =>
    embedPendingChunks({ db: indexed.db, vectors: indexed.vectors, embedder, ...options });
  return { repo, embedder, embed, ...indexed };
}

test("embeds every chunk once, from its context and text", async (t) => {
  const { db, embed, embedder } = indexWithVectors(t);
  assert.deepEqual(EmbedResultSchema.parse(await embed({ batchSize: 2 })), {
    embedded: 3,
    skipped: 0,
    discarded: 0,
    pending: 0,
    reset: false,
  });
  assertInStep(db, "after embedding");
  assert.equal(embedder.inputs[0], `a.ts › alpha\nexport function alpha() {\n  return 'first';\n}`);

  assert.equal((await embed()).embedded, 0);
  assert.equal(embedder.inputs.length, 3, "nothing is embedded twice");
});

test("vectors cut out of one batch tensor are stored one by one", async (t) => {
  const { db, embed, embedder } = indexWithVectors(t);
  await embed({ batchSize: 3 });
  const rows = db.prepare("SELECT rowid, vec_length(embedding) AS n FROM chunks_vec").all();
  assert.deepEqual(
    rows.map((row) => row["n"]),
    [384, 384, 384],
  );

  const chunks = db
    .prepare("SELECT id, context || char(10) || text AS input FROM chunks ORDER BY id")
    .all()
    .map((row) => ({ id: Number(row["id"]), input: String(row["input"]) }));
  const expected = await embedder.embed(chunks.map(({ input }) => input));
  for (const [index, { id }] of chunks.entries()) {
    const stored = db.prepare("SELECT embedding FROM chunks_vec WHERE rowid = ?").get(BigInt(id));
    const bytes = stored?.["embedding"] as Uint8Array;
    assert.deepEqual(new Float32Array(bytes.slice().buffer), expected[index]?.slice());
  }
});

test("no ghosts stay in any index after an edit, a syntax error or a deletion", async (t) => {
  const { repo, db, scan, embed } = indexWithVectors(t);
  const finds = (word: string) => searchCode(db, word).hits.length;
  await embed();
  assert.equal(finds("first"), 1);

  writeRepoFile(repo, "a.ts", FILES["a.ts"].replace("first", "changed"));
  scan();
  assertInStep(db, "after an edit");
  assert.deepEqual([finds("first"), finds("changed"), finds("second")], [0, 1, 1]);
  await embed();
  assertInStep(db, "after embedding the edit");

  writeRepoFile(repo, "a.ts", "export function broken( {\n");
  assert.equal(scan().parseErrors.length, 1);
  assertInStep(db, "after a syntax error");
  assert.deepEqual([finds("changed"), finds("second"), finds("broken")], [0, 0, 1]);

  rmSync(join(repo, "a.ts"));
  scan();
  assertInStep(db, "after a deletion");
  assert.deepEqual([finds("broken"), finds("third")], [0, 1]);
});

test("unchanged chunks keep their embedding when the file around them changes", async (t) => {
  const { repo, db, scan, embed, embedder } = indexWithVectors(t);
  await embed();
  const row = () => db.prepare("SELECT id, start_line FROM chunks WHERE name = 'beta'").get();
  const before = row();
  embedder.inputs.length = 0;

  writeRepoFile(repo, "a.ts", `// moved down\n\n${FILES["a.ts"].replace("first", "edited")}`);
  scan();
  assert.deepEqual(statuses(db), ["null pending", "alpha pending", "beta done", "gamma done"]);
  assert.equal(row()?.["id"], before?.["id"]);
  assert.equal(row()?.["start_line"], Number(before?.["start_line"]) + 2);

  await embed();
  assert.equal(embedder.inputs.length, 2);
  assertInStep(db, "after the second embedding");
});

test("a repeated scan parses nothing and keeps the embeddings, as does a new indexer version", async (t) => {
  const { db, vectors, scan } = indexRepo(t, copyFixture(t), { withVectors: true });
  const { embedded } = await embedPendingChunks({ db, vectors, embedder: createFakeEmbedder() });
  assert.ok(embedded > 20);
  const pending = () => count(db, "SELECT count(*) FROM chunks WHERE embed_status <> 'done'");

  assert.equal(scan().parsed, 0);
  assert.equal(pending(), 0);
  db.exec("UPDATE files SET indexer_version = 'older'");
  assert.ok(scan().parsed > 20);
  assert.equal(pending(), 0);
  assertInStep(db, "after parsing again");
});

test("a chunk points to the current row of its symbol", (t) => {
  const { repo, db, scan } = indexWithVectors(t);
  const names = () =>
    db
      .prepare(
        "SELECT chunks.name AS chunk, symbols.name AS symbol FROM chunks LEFT JOIN symbols ON symbols.id = symbol_id ORDER BY 1",
      )
      .all()
      .map((row) => [row["chunk"], row["symbol"]]);
  const expected = [
    ["alpha", "alpha"],
    ["beta", "beta"],
    ["gamma", "gamma"],
  ];
  assert.deepEqual(names(), expected);
  writeRepoFile(repo, "a.ts", `${FILES["a.ts"]}\n`);
  scan();
  assert.deepEqual(names(), expected);
});

test("an abort keeps the finished batches and leaves the rest pending", async (t) => {
  const { db, embed, embedder } = indexWithVectors(t);
  const controller = new AbortController();
  const aborting: Embedder = {
    ...embedder,
    async embed(texts) {
      if (embedder.inputs.length > 0) controller.abort();
      return embedder.embed(texts);
    },
  };
  const { signal } = controller;
  await assert.rejects(embed({ embedder: aborting, batchSize: 1, signal }), { name: "AbortError" });
  assert.deepEqual(statuses(db), ["alpha done", "beta pending", "gamma pending"]);
  assertInStep(db, "after an abort");
  assert.equal(db.isTransaction, false);

  await assert.rejects(embed({ signal }), { name: "AbortError" }, "already aborted");
  assert.equal((await embed()).embedded, 2);
});

test("an abort does not wait for an embedder that hangs", async (t) => {
  const { embed, embedder } = indexWithVectors(t);
  const controller = new AbortController();
  const hanging: Embedder = { ...embedder, embed: () => new Promise(() => {}) };
  const running = embed({ embedder: hanging, signal: controller.signal });
  setImmediate(() => controller.abort(new Error("stop")));
  await assert.rejects(running, /stop/);
});

test("a failing or wrong embedder writes nothing of the batch", async (t) => {
  const { db, embed, embedder } = indexWithVectors(t);
  const failing = (embedBatch: Embedder["embed"]) =>
    embed({ embedder: { ...embedder, embed: embedBatch }, batchSize: 2 });
  await assert.rejects(
    failing(() => Promise.reject(new Error("no memory"))),
    /no memory/,
  );
  await assert.rejects(
    failing(async () => [new Float32Array(384)]),
    /must return 2 vectors of 384/,
  );
  await assert.rejects(
    failing(async (texts) => texts.map(() => new Float32Array(3).fill(1))),
    /must return 2 vectors of 384/,
  );
  assert.deepEqual(statuses(db), ["alpha pending", "beta pending", "gamma pending"]);
  assertInStep(db, "after failures");
});

test("a vector without a direction is not stored: it would come first in every search", async (t) => {
  const { db, embed, embedder } = indexWithVectors(t);
  const faulty: Embedder = {
    ...embedder,
    async embed(texts) {
      const vectors = await embedder.embed(texts);
      vectors[0]?.fill(0);
      vectors[1]?.fill(Number.NaN);
      return vectors;
    },
  };
  const { embedded, skipped, pending } = await embed({ embedder: faulty });
  assert.deepEqual({ embedded, skipped, pending }, { embedded: 1, skipped: 2, pending: 0 });
  assertInStep(db, "after skipping");
  assert.deepEqual(statuses(db), ["alpha skipped", "beta skipped", "gamma done"]);
});

test("chunks that a scan replaces or deletes during the await are not given old vectors", async (t) => {
  const { repo, db, scan, embed, embedder } = indexWithVectors(t);
  const racing: Embedder = {
    ...embedder,
    async embed(texts) {
      const vectors = await embedder.embed(texts);
      if (embedder.inputs.length === 3) {
        writeRepoFile(repo, "a.ts", FILES["a.ts"].replace("first", "newer"));
        rmSync(join(repo, "b.ts"));
        scan();
      }
      return vectors;
    },
  };
  const result = await embed({ embedder: racing, batchSize: 3 });
  // The old alpha and gamma are discarded. The new alpha is embedded in the same run.
  assert.deepEqual(result, { embedded: 2, skipped: 0, discarded: 2, pending: 0, reset: false });
  assert.match(embedder.inputs.at(-1) ?? "", /newer/);
  assertInStep(db, "after the race");
});

test("another model drops the old vectors, also with other dimensions or another dtype", async (t) => {
  const { db, embed, embedder } = indexWithVectors(t);
  await embed();
  for (const other of [
    createFakeEmbedder("other-model"),
    createFakeEmbedder("other-model", 16),
    { ...createFakeEmbedder("other-model", 16), dtype: "fp32" },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Each model replaces the one before.
    const { reset, embedded } = await embed({ embedder: other });
    assert.deepEqual({ reset, embedded }, { reset: true, embedded: 3 });
    assertInStep(db, other.model);
    assert.equal(count(db, "SELECT count(*) FROM chunks WHERE embed_model = ?", other.model), 3);
  }
  await assert.rejects(embed({ embedder: { ...embedder, dimensions: 0 } }), RangeError);
});

test("a switch to another model during the await is noticed", async (t) => {
  const { db, embed, embedder } = indexWithVectors(t);
  const overtaken: Embedder = {
    ...embedder,
    async embed(texts) {
      const other = { model: "other", dimensions: 384, dtype: "q8" };
      withTransaction(db, () => resetVectorTable(db, other));
      return embedder.embed(texts);
    },
  };
  await assert.rejects(embed({ embedder: overtaken }), /switched to another embedding model/);
  assertInStep(db, "after the switch");
});

test("vectors that a connection without sqlite-vec left behind are removed on the next open", async (t) => {
  const repo = createRepo(t, FILES);
  const root = openRepoRoot(repo);
  const location = join(createTempDirectory(t), "index.db");
  const embedder = createFakeEmbedder();
  const first = openDatabase(location);
  scanRepo({ db: first.db, root, indexer: createCoreIndexer(first.db, root) });
  await embedPendingChunks({ ...first, embedder });
  first.db.close();

  // Without the extension the index can still be changed, but not chunks_vec.
  const plain = openDatabase(location, { vectorExtension: false });
  const indexer = createCoreIndexer(plain.db, root);
  rmSync(join(repo, "b.ts"));
  scanRepo({ db: plain.db, root, indexer });
  // The next chunk must not get the id of the deleted one, whose vector is still there.
  writeRepoFile(repo, "c.ts", "export function delta() {}\n");
  scanRepo({ db: plain.db, root, indexer });
  plain.db.close();

  const { db, vectors } = openDatabase(location);
  onCleanup(t, () => db.close());
  assertInStep(db, "after opening with sqlite-vec again");
  assert.deepEqual(statuses(db), ["alpha done", "beta done", "delta pending"]);
  assert.equal((await embedPendingChunks({ db, vectors, embedder })).embedded, 1);
});

test("without sqlite-vec, storing vectors is an error that says why", async (t) => {
  const { db, vectors } = indexRepo(t, createRepo(t, FILES));
  const embedding = embedPendingChunks({ db, vectors, embedder: createFakeEmbedder() });
  await assert.rejects(embedding, /cannot be stored: Disabled by the caller/);
});

test("progress says how long the rest will take", () => {
  assert.equal(describeProgress(64, 0, 5000), "Embedded 64 of 64 chunks");
  assert.equal(describeProgress(0, 10, 5000), "Embedded 0 of 10 chunks");
  assert.equal(describeProgress(64, 436, 5000), "Embedded 64 of 500 chunks, about 35 s left");
  assert.equal(
    describeProgress(64, 17_536, 5000),
    "Embedded 64 of 17600 chunks, about 23 min left",
  );
});

test("rejects an invalid batch size", async (t) => {
  const { embed } = indexWithVectors(t);
  await Promise.all(
    [0, -1, 1.5, 257, Number.NaN].map((batchSize) =>
      assert.rejects(embed({ batchSize }), RangeError, String(batchSize)),
    ),
  );
});

test("the content of a chunk cannot be changed in place", (t) => {
  const { db } = indexWithVectors(t);
  assert.throws(() => db.exec("UPDATE chunks SET text = 'x'"), /cannot change/);
});

test("offline without a model fails at once, without network or library", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("network")));
  const cacheDir = createTempDirectory(t);
  await assert.rejects(
    createTransformersEmbedder({ cacheDir, offline: true }),
    /all-MiniLM-L6-v2 is not in .*Run "repo-intel index" once without --offline/,
  );
  assert.equal(fetch.mock.callCount(), 0);
});
