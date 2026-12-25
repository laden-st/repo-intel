import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { withTransaction } from "../src/db/transaction.ts";
import { resetVectorTable } from "../src/db/vector.ts";
import {
  embedPendingChunks,
  openDatabase,
  searchCode,
  searchCodeHybrid,
  SearchResultSchema,
  type Embedder,
  type SearchOptions,
  type SearchResult,
} from "../src/index.ts";
import { toIndexedText, toQueryTerms } from "../src/search/terms.ts";
import { copyFixture, createFakeEmbedder, createRepo, indexRepo, onCleanup } from "./helpers.ts";

const FILES = {
  "src/users/remove.ts": "export function deleteUser(id: number) {\n  return id;\n}\n",
  "src/users/create.ts": "export function createUser(name: string) {\n  return name;\n}\n",
  "src/orders/drop.js": "export function deleteOrder(key) {\n  return key;\n}\n",
  "src/view.tsx": "export const UserCard = () => <div>text</div>;\n",
};

const found = (result: SearchResult) => result.hits.map(({ path }) => path);

async function indexWithVectors(t: TestContext, files: Record<string, string> = FILES) {
  const { db, vectors } = indexRepo(t, createRepo(t, files), { withVectors: true });
  const embedder = createFakeEmbedder();
  await embedPendingChunks({ db, vectors, embedder });
  const search = async (query: string, options: SearchOptions = {}) =>
    SearchResultSchema.parse(await searchCodeHybrid(db, query, { vectors, embedder, ...options }));
  return { db, vectors, embedder, search };
}

test("splits compound identifiers and keeps them whole", () => {
  assert.deepEqual(toQueryTerms("getHTTPResponseCode2"), [
    "gethttpresponsecode2",
    "get",
    "http",
    "response",
    "code",
    "2",
  ]);
  assert.deepEqual(toQueryTerms("snake_case $el UPPER_CASE"), [
    "snake_case",
    "snake",
    "case",
    "$el",
    "el",
    "upper_case",
    "upper",
  ]);
  assert.deepEqual(toQueryTerms("simple Simple"), ["simple"]);
  assert.deepEqual(toQueryTerms("Привіт naïveValue"), ["привіт", "naïvevalue", "naïve", "value"]);
  assert.equal(toQueryTerms(Array.from({ length: 500 }, (_, i) => `w${i}`).join(" ")).length, 32);
  assert.equal(toIndexedText("plain words"), "plain words");
  assert.equal(toIndexedText("getUser(getUser)"), "getUser(getUser)\nget user");
});

test("finds identifiers whole, by part, by prefix and by path", (t) => {
  const { db } = indexRepo(t, copyFixture(t));
  const first = (query: string) => {
    const [hit] = SearchResultSchema.parse(searchCode(db, query)).hits;
    return hit && `${hit.path} ${hit.symbolName}`;
  };
  assert.equal(first("capitalize"), "src/utils/strings.ts capitalize");
  assert.equal(first("toPosixPath"), "src/windows/Path Utils.ts toPosixPath");
  assert.equal(first("posix path"), "src/windows/Path Utils.ts toPosixPath");
  assert.equal(first("WINDOWS_SAMPLES"), "src/windows/Path Utils.ts WINDOWS_SAMPLES");
  assert.equal(first("samples"), "src/windows/Path Utils.ts WINDOWS_SAMPLES");
  assert.equal(first("quadr"), "src/features/esm-style.ts quadruple");
  assert.equal(first("isEven"), "src/cycle/a.ts isEven");
  assert.match(first("cycle/b.ts") ?? "", /^src\/cycle\/b\.ts /);
  assert.equal(first("Привіт"), "src/features/locales/uk.ts default");
  assert.equal(first("zzzz isEven"), "src/cycle/a.ts isEven", "one known word is enough");
  assert.equal(first("zzzz qqqq"), undefined);
});

test("an exact name comes before longer names", (t) => {
  const { db } = indexRepo(
    t,
    createRepo(t, {
      "a.ts": "export function userNameFormatter() {}\n",
      "b.ts": "export function user() {}\n",
      "c.ts": "export function other() { return user(); }\n",
    }),
  );
  assert.deepEqual(found(searchCode(db, "user")), ["b.ts", "a.ts", "c.ts"]);
});

test("a function that spans several chunks is listed first where it is declared", (t) => {
  const body = Array.from({ length: 80 }, (_, i) => `  step(${i}, "some text to fill the line");`);
  const source = ["export function longOne() {", ...body, "}"].join("\n");
  const { db } = indexRepo(t, createRepo(t, { "long.ts": source }));
  const [first] = searchCode(db, "longOne").hits;
  assert.deepEqual([first?.symbolName, first?.startLine], ["longOne", 1]);
});

test("no query is a syntax error", async (t) => {
  const { db, search } = await indexWithVectors(t);
  for (const query of [
    "",
    " ",
    '"',
    '""',
    '"""',
    "'",
    "*",
    "^",
    "(",
    ")",
    "()",
    "-",
    "+",
    ":",
    "{",
    "\\",
    "\0",
    "foo-bar",
    "a:b",
    "name:user",
    "AND",
    "OR",
    "NOT",
    "NEAR",
    "user AND",
    "OR user",
    "NOT NOT user",
    "NEAR(user, 2)",
    'user" OR "x',
    "{name path} : user",
    "user*",
    "$",
    "$el",
    "$user_name",
    "*user",
    "^user",
    "user; DROP TABLE chunks; --",
    "😀",
    "\u0301",
    "\uD800",
    "ª º ² ½",
    "user ".repeat(5000),
    "x".repeat(100_000),
    Array.from({ length: 3000 }, (_, i) => `term${i}`).join(" "),
  ]) {
    const label = JSON.stringify(query.slice(0, 40));
    assert.doesNotThrow(() => SearchResultSchema.parse(searchCode(db, query)), label);
    // oxlint-disable-next-line no-await-in-loop -- One at a time, to name the query that fails.
    await assert.doesNotReject(search(query), label);
  }
  assert.ok(searchCode(db, "NOT user").hits.length > 0, "operators are plain words");
  assert.deepEqual(searchCode(db, "()").hits, []);
});

test("combines both sources and puts what both found first", async (t) => {
  const { db, search } = await indexWithVectors(t);
  // The fake embedder knows that "erase" means "delete"; the full-text index does not.
  const { mode, hits } = await search("erase user id");
  assert.equal(mode, "hybrid");
  assert.equal(hits[0]?.path, "src/users/remove.ts");
  assert.equal(hits[0]?.matchedBy, "both");
  const order = hits.find(({ path }) => path === "src/orders/drop.js");
  assert.equal(order?.matchedBy, "vector");
  assert.ok(!found(searchCode(db, "erase user id")).includes("src/orders/drop.js"));

  assert.ok(hits.every((hit, i) => i === 0 || hit.score <= (hits[i - 1]?.score ?? 0)));
  const lowestOfBoth = Math.min(...hits.filter((h) => h.matchedBy === "both").map((h) => h.score));
  assert.ok(lowestOfBoth > 1 / 61, "two sources beat the first place in one");
  assert.deepEqual(await search("erase user id"), { mode, hits }, "the order is stable");
});

test("scores are the sum of reciprocal ranks with k = 60", async (t) => {
  const { search } = await indexWithVectors(t);
  const { hits } = await search("deleteUser", { limit: 1 });
  assert.equal(hits[0]?.score, 1 / 61 + 1 / 61);
});

test("filters apply to both sources before the limit", async (t) => {
  const { db, search } = await indexWithVectors(t);
  assert.deepEqual(found(await search("delete", { pathPrefix: "src/orders/" })), [
    "src/orders/drop.js",
  ]);
  // The nearest vector is outside the filter; its place must not be lost.
  assert.deepEqual(found(await search("erase user", { pathPrefix: "src/orders", limit: 1 })), [
    "src/orders/drop.js",
  ]);
  assert.deepEqual(found(await search("user", { language: "tsx" })), ["src/view.tsx"]);
  assert.deepEqual(
    found(await search("delete", { language: "javascript", pathPrefix: "src/users/" })),
    [],
  );
  assert.equal((await search("user", { limit: 2 })).hits.length, 2);
  for (const pathPrefix of ["src\\users\\", "./src/users/", "src/users"]) {
    assert.deepEqual(
      new Set(found(searchCode(db, "user", { pathPrefix }))),
      new Set(["src/users/create.ts", "src/users/remove.ts"]),
    );
  }
  assert.equal(found(searchCode(db, "user", { pathPrefix: "." })).length, 3);
  assert.deepEqual(found(searchCode(db, "user", { pathPrefix: "SRC_users%" })), [], "no wildcards");
});

test("rejects invalid options, before the query is embedded", async (t) => {
  const { db, vectors, embedder } = await indexWithVectors(t);
  embedder.inputs.length = 0;
  for (const limit of [0, -1, 1.5, 101, Number.NaN]) {
    assert.throws(() => searchCode(db, "x", { limit }), RangeError, String(limit));
  }
  await assert.rejects(searchCodeHybrid(db, "x", { vectors, embedder, limit: -1 }), RangeError);
  for (const pathPrefix of ["../", "/etc", "C:/x", "src/../..", "a\0b", "src//x", "/"]) {
    const expected = { name: "PathError", code: "INVALID" };
    assert.throws(() => searchCode(db, "x", { pathPrefix }), expected, pathPrefix);
  }
  assert.throws(() => searchCode(db, "x", { language: "cobol" as "jsx" }), { name: "ZodError" });
  assert.deepEqual(embedder.inputs, []);
});

/** Searches and returns why vectors were not used. */
async function reasonOf(
  setup: Pick<ReturnType<typeof indexRepo>, "db" | "vectors">,
  used?: Embedder,
  query = "user",
): Promise<string> {
  const result = await searchCodeHybrid(setup.db, query, {
    vectors: setup.vectors,
    ...(used && { embedder: used }),
  });
  assert.ok(result.mode === "fts-only");
  if (query === "user") assert.ok(result.hits.length > 0, "full text still works");
  return result.vectorReason;
}

test("falls back to full text and says why", async (t) => {
  const repo = createRepo(t, FILES);
  const embedder = createFakeEmbedder();

  const disabled = indexRepo(t, repo);
  assert.equal(await reasonOf(disabled, embedder), "Disabled by the caller");

  const broken = openDatabase(":memory:", { vectorExtension: "no-such-extension" });
  onCleanup(t, () => broken.db.close());
  const reason = await reasonOf({ db: disabled.db, vectors: broken.vectors }, embedder);
  assert.match(reason, /^sqlite-vec failed to load/);

  const available = indexRepo(t, repo, { withVectors: true });
  assert.equal(await reasonOf(available, embedder), "No chunk has been embedded yet");
  await embedPendingChunks({ ...available, embedder });
  assert.equal(await reasonOf(available), "No embedder was given");
  assert.equal(await reasonOf(available, embedder, " "), "The query is empty");
  assert.match(
    await reasonOf(available, createFakeEmbedder("other")),
    /vectors of fake .* not of other/,
  );
  const failing = { ...embedder, embed: () => Promise.reject(new Error("no memory")) };
  assert.match(await reasonOf(available, failing), /could not be embedded: Error: no memory/);
  const useless = { ...embedder, embed: async () => [new Float32Array(384)] };
  assert.match(await reasonOf(available, useless), /no usable vector/);

  const overtaken: Embedder = {
    ...embedder,
    async embed(texts) {
      const other = { model: "other", dimensions: 8, dtype: "q8" };
      withTransaction(available.db, () => resetVectorTable(available.db, other));
      return embedder.embed(texts);
    },
  };
  assert.equal(await reasonOf(available, overtaken), "No chunk has been embedded yet");
});

test("the snippet shows the lines that match", (t) => {
  const lines = Array.from({ length: 18 }, (_, i) => `  note(${i});`);
  lines[12] = "  needle();";
  const source = `function f() {\n${lines.join("\n")}\n}\n`;
  const { db } = indexRepo(t, createRepo(t, { "f.ts": source }));
  const [hit] = searchCode(db, "needle").hits;
  assert.equal(hit?.snippet.split("\n").length, 6);
  assert.match(hit.snippet, /needle/);
  assert.deepEqual([hit.startLine, hit.endLine], [1, 20]);
});
