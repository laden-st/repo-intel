import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  CodeSymbolSchema,
  IndexResultSchema,
  IndexStatusSchema,
  SearchResultSchema,
  TRANSFORMERS_SPACE,
} from "@repo-intel/core";

import { lockIndex } from "../../core/src/db/lock.ts";
import {
  createFakeEmbedder,
  createTempDirectory,
  writeCrashingFile,
  writeRepoFile,
} from "../../core/test/helpers.ts";
import { errorOf, get, send, startTestServer, type Answer } from "./helpers.ts";

const POST = { method: "POST" };

const resultOf = ({ status, body }: Answer) => {
  assert.equal(status, 200, body);
  return IndexResultSchema.parse(JSON.parse(body));
};

test("a reindex brings new code into the answers", async (t) => {
  const { server, repo } = await startTestServer(t);
  const find = () => get(server, CodeSymbolSchema.array(), "/api/symbols?q=freshlyAdded");
  assert.deepEqual(await find(), []);
  writeRepoFile(repo, "src/fresh.ts", "export function freshlyAdded() {}\n");
  rmSync(join(repo, "src/utils/strings.ts"));
  const { scan, embed, embedError } = resultOf(await send(server, "/api/reindex", POST));
  assert.deepEqual([scan.added, scan.removed, embed, embedError], [1, 1, null, null]);
  assert.equal((await find())[0]?.path, "src/fresh.ts");
  const gone = await get(server, SearchResultSchema, "/api/search?q=capitalize&path=src/utils/str");
  assert.deepEqual(gone.hits, []);
});

test("a second reindex at the same time is refused, and a later one is not", async (t) => {
  const { server } = await startTestServer(t);
  const answers = await Promise.all([1, 2, 3].map(() => send(server, "/api/reindex", POST)));
  assert.deepEqual(answers.map(({ status }) => status).toSorted(), [200, 409, 409]);
  const refused = answers.filter(({ status }) => status === 409);
  for (const answer of refused) assert.equal(errorOf(answer).code, "REINDEX_RUNNING");
  resultOf(await send(server, "/api/reindex", POST));
});

test("a reindex is refused while another program updates the index", async (t) => {
  const { server, repo } = await startTestServer(t);
  const unlock = lockIndex(join(repo, ".repo-intel/index.db"));
  const answer = await send(server, "/api/reindex", POST);
  unlock();
  assert.deepEqual([answer.status, errorOf(answer).code], [409, "REINDEX_RUNNING"]);
  assert.match(errorOf(answer).message, /by another program/);
  resultOf(await send(server, "/api/reindex", POST));
});

test("requests are answered while the index is written", async (t) => {
  const { server, repo } = await startTestServer(t);
  for (let i = 0; i < 300; i++) {
    writeRepoFile(repo, `src/many/f${i}.ts`, `export const many${i} = ${i};\n`.repeat(20));
  }
  const finished = new AbortController();
  const reindex = send(server, "/api/reindex", POST).finally(() => finished.abort());
  let answered = 0;
  while (!finished.signal.aborted) {
    // oxlint-disable-next-line no-await-in-loop -- One after the other, as long as it takes.
    const answers = await Promise.all([
      send(server, "/api/status"),
      send(server, "/api/search?q=many%20capitalize&limit=100"),
      send(server, "/api/graph"),
    ]);
    for (const { status, body } of answers) assert.equal(status, 200, body);
    answered++;
  }
  assert.equal(resultOf(await reindex).scan.added, 300);
  assert.ok(answered > 1);
  assert.equal((await get(server, IndexStatusSchema, "/api/status")).files, 323);
});

test("a file that crashes the parser does not end the server", async (t) => {
  const { server, repo, logged } = await startTestServer(t);
  writeCrashingFile(repo, "src/evil.ts");
  const { restarts, scan } = resultOf(await send(server, "/api/reindex", POST));
  assert.equal(restarts, 1);
  assert.deepEqual(
    scan.parseErrors.map(({ path }) => path),
    ["src/evil.ts"],
  );
  assert.ok(logged.some((line) => /The parser crashed on src\/evil\.ts/.test(line)));
  assert.equal((await get(server, IndexStatusSchema, "/api/status")).parseErrors.length, 1);
});

test("embeds what is new, unless it is told not to", async (t) => {
  const embedder = createFakeEmbedder(TRANSFORMERS_SPACE.model);
  const { server } = await startTestServer(t, { vectors: true, embedder });
  const reindex = async (body: string) =>
    resultOf(await send(server, "/api/reindex", { ...POST, body }));
  assert.equal((await reindex('{"noVectors":true}')).embed, null);
  assert.equal(embedder.inputs.length, 0);
  const { embed } = await reindex('{"noVectors":false}');
  assert.ok(embed && embed.embedded > 0 && embed.pending === 0);
  const found = await get(server, SearchResultSchema, "/api/search?q=capitalize");
  assert.equal(found.mode, "hybrid", "the connection was opened before there were vectors");
});

test("without the model the index is complete, and the answer does not say where it was", async (t) => {
  const cacheDir = createTempDirectory(t);
  const { server, logged } = await startTestServer(t, { vectors: true, cacheDir });
  const answer = await send(server, "/api/reindex", POST);
  const { embed, embedError, scan } = resultOf(answer);
  assert.deepEqual([embed, scan.indexed], [null, 23]);
  assert.match(embedError ?? "", /could not be loaded/);
  assert.ok(!answer.body.includes(JSON.stringify(cacheDir).slice(1, -1)));
  assert.ok(logged.some((line) => line.includes(cacheDir)));
});

test("a wrong body is refused before anything starts", async (t) => {
  const { server } = await startTestServer(t);
  await Promise.all(
    ["{", "[]", "1", '{"noVectors":"yes"}', '{"unknown":1}'].map(async (body) => {
      const answer = await send(server, "/api/reindex", { ...POST, body });
      assert.deepEqual([answer.status, errorOf(answer).code], [400, "BAD_REQUEST"], body);
    }),
  );
});

test("closing the server ends a running reindex", async (t) => {
  const { server, repo } = await startTestServer(t);
  for (let i = 0; i < 300; i++)
    writeRepoFile(repo, `src/many/f${i}.ts`, `export const x${i} = 1;\n`);
  const reindex = send(server, "/api/reindex", POST).catch((error: Error) => error);
  // Enough to have started the process, too little to have finished.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const startedAt = performance.now();
  await server.close();
  assert.ok(performance.now() - startedAt < 5000);
  const outcome = await reindex;
  // The answer may still get out before the connection is closed.
  if (!(outcome instanceof Error)) assert.equal(outcome.status, 503);
  await assert.rejects(send(server, "/api/health"), { code: "ECONNREFUSED" });
});
