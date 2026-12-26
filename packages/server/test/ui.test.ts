import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createTempDirectory, writeRepoFile } from "../../core/test/helpers.ts";
import { readUi, UI_FILES } from "../src/ui.ts";
import { errorOf, send, startTestServer } from "./helpers.ts";

const NOTHING_ALLOWED = "default-src 'none'; frame-ancestors 'none'";

/** Stands for the built page, so that these tests need no build. The real one is tested in browsers. */
function createUi(t: TestContext) {
  const directory = createTempDirectory(t);
  for (const { file } of UI_FILES) writeRepoFile(directory, file, `content of ${file}`);
  // These lie there, but are not in the list.
  writeRepoFile(directory, "licenses.json", "secret");
  writeRepoFile(directory, "assets/.env", "secret");
  return readUi(directory);
}

test("the page and its files are served, and only the page may run scripts", async (t) => {
  const { server } = await startTestServer(t, { ui: createUi(t) });
  await Promise.all(
    UI_FILES.map(async ({ route, file, type }) => {
      const answer = await send(server, route);
      assert.deepEqual([answer.status, answer.body], [200, `content of ${file}`]);
      assert.equal(answer.headers["content-type"], type);
      assert.equal(answer.headers["cache-control"], "no-store");
      assert.equal(answer.headers["x-content-type-options"], "nosniff");
      assert.equal(answer.headers["cross-origin-resource-policy"], "same-origin");
      const policy = String(answer.headers["content-security-policy"]);
      if (route !== "/") return assert.equal(policy, NOTHING_ALLOWED, route);
      assert.match(policy, /^default-src 'none'; script-src 'self'; /);
      assert.match(policy, /; frame-ancestors 'none'$/);
      return assert.doesNotMatch(policy, /script-src[^;]*unsafe|\*|https?:/);
    }),
  );
  const query = await send(server, "/?q=<script>");
  assert.equal(query.body, "content of index.html", "a query changes nothing");
  const head = await send(server, "/", { method: "HEAD" });
  assert.deepEqual([head.status, head.body], [200, ""]);
  // The page does not make the policy of the API any weaker.
  const { headers } = await send(server, "/api/status");
  assert.equal(headers["content-security-policy"], NOTHING_ALLOWED);
});

test("a path that is not in the list leads nowhere, whatever is on the disk", async (t) => {
  const { server } = await startTestServer(t, { ui: createUi(t) });
  const paths = [
    "/index.html",
    "/licenses.json",
    "/assets",
    "/assets/",
    "/assets/.env",
    "/assets/..%2flicenses.json",
    "/assets/..%5clicenses.json",
    "/assets/index.js/",
    "/assets/INDEX.js",
    "/assets/index.js%00",
    "/assets/index.js::$DATA",
    "//assets/index.js",
    "/../../package.json",
    "/C:/Windows/win.ini",
    "/.env",
  ];
  await Promise.all(
    paths.map(async (path) => {
      const answer = await send(server, path);
      assert.deepEqual([answer.status, errorOf(answer).code], [404, "UNKNOWN_ROUTE"], path);
      assert.equal(answer.headers["content-security-policy"], NOTHING_ALLOWED, path);
    }),
  );
  // The HTTP library itself refuses these, before anything of ours sees them.
  for (const path of ["/%2e%2e/%2e%2e/package.json", "/assets/%2e%2e/licenses.json"]) {
    // oxlint-disable-next-line no-await-in-loop -- Quick, and simpler to read.
    const answer = await send(server, path);
    assert.deepEqual([answer.status, answer.body], [400, ""], path);
  }
  await Promise.all(
    ["POST", "PUT", "DELETE"].map(async (method) => {
      assert.equal((await send(server, "/", { method })).status, 404, method);
    }),
  );
});

test("the page is behind the same checks as the API", async (t) => {
  const { server } = await startTestServer(t, { ui: createUi(t) });
  const foreign = [
    { headers: { host: `evil.com:${server.port}` }, code: "FORBIDDEN_HOST" },
    { headers: { host: "127.0.0.1" }, code: "FORBIDDEN_HOST" },
    { headers: { origin: "https://evil.com" }, code: "FORBIDDEN_ORIGIN" },
    { headers: { origin: "null" }, code: "FORBIDDEN_ORIGIN" },
  ];
  await Promise.all(
    UI_FILES.flatMap(({ route }) =>
      foreign.map(async ({ headers, code }) => {
        const answer = await send(server, route, { headers });
        assert.deepEqual([answer.status, errorOf(answer).code], [403, code], route);
        assert.equal(answer.headers["content-security-policy"], NOTHING_ALLOWED);
      }),
    ),
  );
  const own = await send(server, "/assets/index.js", { headers: { origin: server.url } });
  assert.equal(own.status, 200);
});

test("without --ui there is no page, and an incomplete one is an error at the start", async (t) => {
  const { server } = await startTestServer(t);
  await Promise.all(
    UI_FILES.map(async ({ route }) => assert.equal((await send(server, route)).status, 404)),
  );
  const directory = createTempDirectory(t);
  writeRepoFile(directory, "index.html", "");
  assert.throws(() => readUi(directory), /The web UI is not complete\. "pnpm build" makes it/);
});
