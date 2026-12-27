import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  CitationResultSchema,
  CodeSymbolSchema,
  DependencyGraphSchema,
  ExportResolutionSchema,
  FileDependencySchema,
  FileDependentSchema,
  HealthSchema,
  ImpactedFileSchema,
  ImportCycleSchema,
  IndexStatusSchema,
  SearchResultSchema,
} from "@repo-intel/core";

import { createTempDirectory, writeRepoFile } from "../../core/test/helpers.ts";
import { copyIndexedFixture } from "../../mcp/test/helpers.ts";
import { encode, errorOf, get, send, startTestServer } from "./helpers.ts";

test("every route answers with what its schema says", async (t) => {
  const { server } = await startTestServer(t);
  const math = encode("src/utils/math.ts");

  assert.equal((await get(server, HealthSchema, "/api/health")).ok, true);
  const status = await get(server, IndexStatusSchema, "/api/status");
  assert.deepEqual([status.files, status.vectors.vectorMode], [23, "unavailable"]);

  const search = "/api/search?q=capitalize%20text&limit=2&path=src/&lang=typescript&ftsOnly=true";
  const found = await get(server, SearchResultSchema, search);
  assert.equal(found.hits[0]?.path, "src/utils/strings.ts");
  assert.ok(found.hits.length <= 2);

  const symbols = await get(server, CodeSymbolSchema.array(), "/api/symbols?q=Report&limit=1");
  assert.deepEqual(
    symbols.map(({ name }) => name),
    ["Report"],
  );

  const graph = await get(server, DependencyGraphSchema, "/api/graph");
  const runtime = await get(server, DependencyGraphSchema, "/api/graph?includeTypeOnly=false");
  assert.ok(graph.edges.some(({ isTypeOnly }) => isTypeOnly));
  assert.ok(runtime.edges.length > 0 && runtime.edges.every(({ isTypeOnly }) => !isTypeOnly));

  const cycles = await get(server, ImportCycleSchema.array(), "/api/cycles");
  assert.deepEqual(cycles, [{ files: ["src/cycle/a.ts", "src/cycle/b.ts"] }]);
  await get(server, ImportCycleSchema.array(), "/api/cycles?includeTypeOnly=true");

  const deps = await get(server, FileDependencySchema.array(), "/api/deps?path=src%5Cindex.ts");
  assert.ok(deps.length > 0);
  const dependents = await get(
    server,
    FileDependentSchema.array(),
    `/api/dependents?path=${math}&includeTypeOnly=true`,
  );
  assert.ok(dependents.some(({ path }) => path === "src/utils/index.ts"));
  const near = await get(server, ImpactedFileSchema.array(), `/api/impact?path=${math}&depth=1`);
  const all = await get(server, ImpactedFileSchema.array(), `/api/impact?path=${math}`);
  assert.ok(near.length > 0 && all.length > near.length);

  const exported = await get(
    server,
    ExportResolutionSchema,
    "/api/export?path=src/index.ts&name=sum",
  );
  assert.ok(exported.status === "resolved" && exported.target.path === "src/utils/math.ts");

  const cite = (value: string) =>
    get(server, CitationResultSchema, `/api/cite?value=${encode(value)}`);
  assert.equal((await cite("src/index.ts:1-2")).valid, true);
  const wrong = await cite(".env:1");
  assert.ok(!wrong.valid && wrong.code === "DENIED");
});

test("wrong input is refused with 400 and a reason", async (t) => {
  const { server, logged } = await startTestServer(t);
  const cases: [string, RegExp][] = [
    ["/api/search", /^q: /],
    ["/api/search?q=x&limit=0", /limit must be an integer from 1 to 100/],
    ["/api/search?q=x&limit=1e2", /^limit: Expected a positive integer/],
    ["/api/search?q=x&limit=-1", /^limit: /],
    ["/api/search?q=x&lang=cobol", /^lang: /],
    ["/api/search?q=x&ftsOnly=yes", /^ftsOnly: /],
    ["/api/search?q=x&path=../", /Invalid path/],
    ["/api/search?q=x&limt=5", /limt/],
    ["/api/symbols?q=x&limit=501", /from 1 to 500/],
    ["/api/impact?path=src/index.ts&depth=0", /maxDepth must be a positive integer/],
    ["/api/deps", /^path: /],
    ["/api/deps?path=", /^path: /],
    ["/api/export?path=src/index.ts", /^name: /],
    ["/api/status?x=1", /x/],
    ["/api/health?x=1", /x/],
  ];
  await Promise.all(
    cases.map(async ([path, message]) => {
      const answer = await send(server, path);
      assert.equal(answer.status, 400, path);
      assert.match(errorOf(answer).message, message, path);
    }),
  );
  const unknown = await send(server, "/api/unknown");
  assert.deepEqual([unknown.status, errorOf(unknown).code], [404, "UNKNOWN_ROUTE"]);
  assert.equal((await send(server, "/")).status, 404);
  assert.equal((await send(server, "/api/reindex")).status, 404, "only POST");
  assert.deepEqual(logged, []);
});

test("a path cannot lead out of the repository, and an error does not tell where that is", async (t) => {
  const repo = copyIndexedFixture(t);
  const outside = createTempDirectory(t);
  writeRepoFile(outside, "secret.ts", "export const secret = 1;\n");
  symlinkSync(outside, join(repo, "src/linked"), "junction");
  const { server, logged } = await startTestServer(t, { repo });

  const paths: [string, number, string][] = [
    ["../secret.ts", 403, "OUTSIDE_ROOT"],
    ["src\\..\\..\\secret.ts", 403, "OUTSIDE_ROOT"],
    [process.platform === "win32" ? "D:/x.ts" : "/etc/passwd", 403, "OUTSIDE_ROOT"],
    ["//server/share/x.ts", 403, "OUTSIDE_ROOT"],
    ["src/linked/secret.ts", 403, "OUTSIDE_ROOT"],
    [".env", 403, "DENIED"],
    [".repo-intel/index.db", 403, "DENIED"],
    ["src/config/.env.local", 403, "DENIED"],
    ["src/\0.ts", 400, "INVALID"],
    ["src/missing.ts", 404, "NOT_FOUND"],
    ["package.json", 404, "NOT_INDEXED"],
  ];
  if (process.platform === "win32") paths.push([".env::$DATA", 400, "INVALID"]);
  const calls = paths.flatMap(([path, status, code]) =>
    ["deps?", "dependents?", "impact?", "export?name=x&"].map((route) => ({
      url: `/api/${route}path=${encode(path)}`,
      status,
      code,
    })),
  );
  await Promise.all(
    calls.map(async ({ url, status, code }) => {
      const answer = await send(server, url);
      assert.deepEqual([answer.status, errorOf(answer).code], [status, code], url);
      for (const place of [repo, outside, process.cwd(), "secret = 1", "    at "]) {
        assert.ok(!answer.body.includes(JSON.stringify(place).slice(1, -1)), answer.body);
      }
    }),
  );
  assert.deepEqual(logged, []);
});

test("an internal error is a 500 without its details", async (t) => {
  const { server, logged, repo } = await startTestServer(t);
  // A row that breaks the contract of the answer.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(repo, ".repo-intel/index.db"));
  db.exec("UPDATE symbols SET kind = 'C:\\secret'");
  db.close();
  const answer = await send(server, "/api/symbols?q=Report");
  assert.equal(answer.status, 500);
  assert.deepEqual(errorOf(answer), {
    code: "INTERNAL",
    message: "Internal error. The log of the server says more",
  });
  assert.equal(logged.length, 1);
});
