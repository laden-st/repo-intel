import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { api } from "../src/api.ts";
import { RequestError, toErrorText, type RequestErrorCode } from "../src/lib/errors.ts";

const signal = new AbortController().signal;

/** Answers every request like this, and remembers what was asked. */
function answerWith(t: TestContext, respond: () => Response | Promise<Response>) {
  const { mock } = t.mock.method(globalThis, "fetch", async () => respond());
  return () => mock.calls.map(({ arguments: [url, init] }) => ({ url: String(url), init }));
}

const refuse = (status: number, code: string, message: string) => () =>
  Response.json({ error: { code, message } }, { status });

test("sends what was asked for and leaves out what was not", async (t) => {
  const requests = answerWith(t, () => Response.json({ mode: "hybrid", hits: [] }));
  await api.search({ query: "a&b=ü", pathPrefix: "src/", ftsOnly: false }, signal);
  await api.search({ query: "x", language: "tsx", limit: 5, ftsOnly: true }, signal);
  assert.deepEqual(
    requests().map(({ url }) => url),
    [
      "/api/search?q=a%26b%3D%C3%BC&path=src%2F&ftsOnly=false",
      "/api/search?q=x&lang=tsx&limit=5&ftsOnly=true",
    ],
  );
});

test("a reindex is a POST with JSON", async (t) => {
  const requests = answerWith(t, refuse(409, "REINDEX_RUNNING", "Another reindex"));
  await assert.rejects(api.reindex(true), { name: "RequestError", code: "REINDEX_RUNNING" });
  const [{ url, init } = {}] = requests();
  assert.deepEqual([url, init?.method, init?.body], ["/api/reindex", "POST", '{"noVectors":true}']);
});

test("every failure is an error with a code and a text for people", async (t) => {
  const cases: [() => Response | Promise<Response>, RequestErrorCode, RegExp][] = [
    [refuse(400, "BAD_REQUEST", "limit: too large"), "BAD_REQUEST", /^limit: too large$/],
    [refuse(403, "DENIED", "Path is never indexed"), "DENIED", /never indexed/],
    [refuse(404, "NOT_INDEXED", "Path is not in the index"), "NOT_INDEXED", /not in the index/],
    [refuse(500, "INTERNAL", "Internal error"), "INTERNAL", /^Internal error$/],
    [refuse(500, "SOMETHING_NEW", "?"), "UNEXPECTED_ANSWER", /HTTP 500/],
    [() => Response.json({ files: "many" }), "UNEXPECTED_ANSWER", /same version/],
    // The proxy, when the server does not run.
    [() => new Response("", { status: 500 }), "UNREACHABLE", /Is "repo-intel serve" still running/],
    [() => Promise.reject(new TypeError("Failed to fetch")), "UNREACHABLE", /does not answer/],
  ];
  for (const [respond, code, text] of cases) {
    answerWith(t, respond);
    // oxlint-disable-next-line no-await-in-loop -- Each one replaces `fetch`.
    await assert.rejects(api.status(signal), (error: unknown) => {
      assert.ok(error instanceof RequestError);
      assert.equal(error.code, code);
      assert.match(toErrorText(error), text);
      return true;
    });
    t.mock.restoreAll();
  }
  assert.match(toErrorText(new Error("x is not a function")), /this page failed: x is not/);
});

test("a request that was given up is not reported as a failure of the server", async (t) => {
  const controller = new AbortController();
  answerWith(t, async () => {
    controller.abort(new Error("no longer wanted"));
    throw new DOMException("aborted", "AbortError");
  });
  await assert.rejects(api.status(controller.signal), /no longer wanted/);
});
