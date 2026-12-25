import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { createRepo, onCleanup } from "./helpers.ts";

test("nothing but the model embedder imports the model library", (t) => {
  // In a process of its own: here the helpers have loaded the modules already.
  const script = `
    import { registerHooks } from "node:module";
    const imported = [];
    registerHooks({
      resolve(specifier, context, nextResolve) {
        imported.push(specifier);
        return nextResolve(specifier, context);
      },
    });
    const core = await import(${JSON.stringify(import.meta.resolve("../src/index.ts"))});
    const { db } = core.openDatabase(":memory:");
    const root = core.openRepoRoot(${JSON.stringify(createRepo(t, { "a.ts": "const a = 1;\n" }))});
    core.scanRepo({ db, root, indexer: core.createCoreIndexer(db, root) });
    console.log(JSON.stringify({ imported, hits: core.searchCode(db, "a").hits.length }));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script]);
  const { imported, hits } = JSON.parse(output.toString()) as { imported: string[]; hits: number };
  assert.equal(hits, 1);
  assert.ok(imported.includes("oxc-parser"), "the hook sees the imports of the package");
  assert.deepEqual(
    imported.filter((specifier) => /huggingface|onnx/.test(specifier)),
    [],
  );
});

const similarity = (a: Float32Array, b: Float32Array) =>
  a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0);

const REAL = process.env["REPO_INTEL_REAL_EMBEDDINGS"] === "1";

// Downloads about 23 MB on first use, to REPO_INTEL_MODEL_CACHE or the default directory.
test("the real model", { skip: !REAL && "set REPO_INTEL_REAL_EMBEDDINGS=1" }, async (t) => {
  const { createTransformersEmbedder } = await import("../src/index.ts");
  const cacheDir = process.env["REPO_INTEL_MODEL_CACHE"];
  const options = cacheDir === undefined ? {} : { cacheDir };
  // The first call may download; what counts is that the second one needs no network.
  await (await createTransformersEmbedder(options)).dispose();
  const fetch = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("network")));
  const { env } = await import("@huggingface/transformers");
  const libraryFetch = t.mock.method(env, "fetch", () => Promise.reject(new Error("network")));
  const embedder = await createTransformersEmbedder({ ...options, offline: true });
  onCleanup(t, () => void embedder.dispose());

  const [question, answer, unrelated] = await embedder.embed([
    "function that adds two numbers",
    "export function sum(a: number, b: number) { return a + b; }",
    "Reads a configuration file from the disk",
  ]);
  assert.ok(question && answer && unrelated);
  assert.deepEqual([embedder.dimensions, embedder.dtype], [384, "q8"]);
  for (const vector of [question, answer, unrelated]) {
    assert.equal(vector.length, 384);
    assert.equal(vector.buffer.byteLength, 384 * 4, "a vector does not hold on to its batch");
    assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-3);
  }
  assert.ok(similarity(question, answer) > similarity(question, unrelated) + 0.2);
  assert.deepEqual(await embedder.embed([]), []);

  const second = await createTransformersEmbedder({ ...options, offline: true });
  const unfinished = second.embed(Array.from({ length: 8 }, () => "some text ".repeat(100)));
  await second.dispose();
  assert.equal((await unfinished).length, 8, "disposing waits for the batch in progress");
  assert.equal(fetch.mock.callCount() + libraryFetch.mock.callCount(), 0);
});
