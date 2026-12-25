import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

import {
  Client,
  JSONRPC_VERSION,
  StreamableHTTPClientTransport,
  type VersionNegotiationMode,
} from "@modelcontextprotocol/client";
import { FindSymbolResultSchema, HealthSchema, IndexStatusSchema } from "@repo-intel/core";

import { copyFixture, GUARD, writeRepoFile } from "../../core/test/helpers.ts";
import { copyIndexedFixture, errorText, PROTOCOLS } from "../../mcp/test/helpers.ts";
import { errorOf, get, send, startTestServer } from "./helpers.ts";

async function connectTo(url: string, mode: VersionNegotiationMode): Promise<Client> {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return client;
}

for (const [version, mode] of Object.entries(PROTOCOLS)) {
  test(`a client of ${version} works over HTTP, also after a reindex`, async (t) => {
    const { server, repo } = await startTestServer(t);
    const client = await connectTo(server.url, mode);
    t.after(() => client.close());
    assert.equal(client.getNegotiatedProtocolVersion(), version);
    assert.equal((await client.listTools()).tools.length, 6);

    const find = async () => {
      const call = { name: "find_symbol", arguments: { query: "freshlyAdded" } };
      const { structuredContent } = await client.callTool(call);
      return FindSymbolResultSchema.parse(structuredContent).symbols.map(({ path }) => path);
    };
    assert.deepEqual(await find(), []);
    writeRepoFile(repo, "src/fresh.ts", "export function freshlyAdded() {}\n");
    assert.equal((await send(server, "/api/reindex", { method: "POST" })).status, 200);
    assert.deepEqual(await find(), ["src/fresh.ts"]);

    const [content] = (await client.readResource({ uri: "repo-intel://status" })).contents;
    assert.ok(content && "text" in content);
    assert.equal(IndexStatusSchema.parse(JSON.parse(content.text)).files, 24);

    const denied = { path: ".env", exportName: "x" };
    const refused = await client.callTool({ name: "resolve_export", arguments: denied });
    assert.match(errorText(refused), /never indexed or returned/);
  });
}

test("an old handshake is answered, and the older transport is not there", async (t) => {
  const { server } = await startTestServer(t);
  const initialize = {
    jsonrpc: JSONRPC_VERSION,
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "raw", version: "1" },
    },
  };
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const body = JSON.stringify(initialize);
  const answer = await send(server, "/mcp", { method: "POST", headers, body });
  assert.equal(answer.status, 200, answer.body);
  assert.match(answer.body, /"protocolVersion":"2025-06-18"/);
  // Without sessions there is no stream to open: neither here nor for HTTP+SSE.
  const stream = { headers: { accept: "text/event-stream" } };
  assert.equal((await send(server, "/mcp", stream)).status, 405);
  assert.equal((await send(server, "/sse", stream)).status, 404);
  assert.equal((await send(server, "/mcp", { method: "DELETE" })).status, 405, "no session to end");

  for (const foreign of [{ origin: "https://evil.com" }, { host: "evil.com" }]) {
    // oxlint-disable-next-line no-await-in-loop -- Two calls.
    const refused = await send(server, "/mcp", {
      method: "POST",
      headers: { ...headers, ...foreign } as Record<string, string>,
      body,
    });
    assert.equal(refused.status, 403);
    assert.match(errorOf(refused).code, /^FORBIDDEN_/);
  }
});

function start(...args: string[]) {
  const main = join(import.meta.dirname, "../src/index.ts");
  return spawn(process.execPath, ["--import", GUARD, main, ...args], { stdio: "pipe" });
}

test("the program prints its address and serves the repository", async (t) => {
  const child = start("--repo", copyIndexedFixture(t), "--port", "0", "--no-vectors");
  const exited = once(child, "close");
  const [line] = (await once(child.stdout, "data")) as [Buffer];
  const url = line.toString().trim();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const port = Number(new URL(url).port);
  assert.equal((await get({ port }, HealthSchema, "/api/health")).ok, true);

  // On Windows, a signal ends a process at once.
  child.kill("SIGTERM");
  const [code] = (await exited) as [number | null];
  if (process.platform !== "win32") assert.equal(code, 0);
});

test("the program does not start with a wrong host, without an index or on a port in use", async (t) => {
  const { server, repo } = await startTestServer(t);
  const cases: [string[], number, RegExp][] = [
    [["--repo", repo, "--host", "0.0.0.0"], 2, /^error: The server only listens on 127\.0\.0\.1/],
    [["--repo", copyFixture(t), "--port", "0"], 1, /^error: There is no index at/],
    [["--repo", repo, "--port", String(server.port)], 1, /^error: listen EADDRINUSE/],
  ];
  await Promise.all(
    cases.map(async ([args, expectedCode, message]) => {
      const child = start(...args);
      const [[code], stdout, stderr] = await Promise.all([
        once(child, "close"),
        text(child.stdout),
        text(child.stderr),
      ]);
      assert.deepEqual([code, stdout], [expectedCode, ""], args.join(" "));
      assert.match(stderr, message);
    }),
  );
});
