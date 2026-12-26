// `explain_with_llm` with the real `fetch`, against a service on this machine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { Client, JSONRPC_VERSION } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { ExplainResult } from "@repo-intel/core";

import { SIGNAL_TEST, waitUntil } from "../../core/test/processes.ts";
import { explain } from "../src/explain.ts";
import { connectClient, copyIndexedFixture, errorText, openTestContext } from "./helpers.ts";

const STDIO = join(import.meta.dirname, "../src/stdio.ts");
const API_KEY = "sk-test-0123456789";
const MAX_RESPONSE_BYTES = 256 * 1024;
const CALL = { name: "explain_with_llm", arguments: { question: "How does capitalize work?" } };

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Service {
  /** What belongs into the environment of whoever uses it. */
  env: Record<string, string>;
  received: Received[];
  /** Resolves when a client has closed its connection before the answer was complete. */
  abandoned: Promise<void>;
}

type Respond = (response: ServerResponse) => void;

/** An OpenAI-compatible service, as far as this program can tell. */
async function startService(t: TestContext, respond: Respond): Promise<Service> {
  const received: Received[] = [];
  const abandoned = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    response.once("close", () => {
      if (!response.writableFinished) abandoned.resolve();
    });
    text(request).then(
      (body) => {
        const { method, url, headers } = request;
        received.push({ method, url, headers, body });
        respond(response);
      },
      () => {},
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const env = {
    REPO_INTEL_LLM_API_KEY: API_KEY,
    REPO_INTEL_LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
    REPO_INTEL_LLM_MODEL: "test-model",
  };
  return { env, received, abandoned: abandoned.promise };
}

const REPLY = {
  answer: "It makes the first letter large (src/utils/strings.ts:1-3), see made/up.ts:5.",
  citations: ["src/utils/strings.ts:1-3", "src/index.ts:999"],
};
const COMPLETION = JSON.stringify({ choices: [{ message: { content: JSON.stringify(REPLY) } }] });

const sendJson =
  (body: string, status = 200): Respond =>
  (response) => {
    response.writeHead(status, { "content-type": "application/json" }).end(body);
  };

/** Asks over MCP, with the `fetch` of Node.js. */
async function ask(t: TestContext, repo: string, env: Record<string, string>) {
  const { context, logged } = openTestContext(t, repo, { env, fetch: globalThis.fetch });
  const client = await connectClient(t, context);
  return { result: await client.callTool(CALL), logged };
}

/** What waits for the service must not wait for ever. */
const LIMIT = { timeout: 60_000 };

test(
  "the program asks the configured service, and never without being allowed to",
  LIMIT,
  async (t) => {
    const repo = copyIndexedFixture(t);
    const answers: Respond[] = [
      sendJson(COMPLETION),
      sendJson(`{"error":"bad key ${API_KEY}"}`, 500),
    ];
    const { env, received } = await startService(t, (response) => answers.shift()?.(response));

    const start = async (...args: string[]) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [STDIO, "--repo", repo, "--no-vectors", ...args],
        env,
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const client = new Client({ name: "test", version: "1" });
      await client.connect(transport);
      t.after(() => client.close());
      return { client, getStderr: () => stderr };
    };

    const online = await start();
    const good = await online.client.callTool(CALL);
    const result = good.structuredContent as ExplainResult;
    assert.ok(result.available, JSON.stringify(good));
    assert.equal(result.answer, REPLY.answer);
    assert.deepEqual(result.verifiedCitations, [
      { path: "src/utils/strings.ts", startLine: 1, endLine: 3 },
    ]);
    assert.deepEqual(
      result.rejectedCitations.map(({ citation, code }) => [citation, code]),
      [
        ["src/index.ts:999", "OUT_OF_RANGE"],
        ["made/up.ts:5", "NOT_INDEXED"],
      ],
    );

    const [request] = received;
    assert.deepEqual([request?.method, request?.url], ["POST", "/v1/chat/completions"]);
    assert.equal(request?.headers.authorization, `Bearer ${API_KEY}`);
    assert.equal(request.headers["content-type"], "application/json");
    const sent = JSON.parse(request.body) as { model: string; messages: { content: string }[] };
    assert.equal(sent.model, "test-model");
    assert.match(sent.messages[1]?.content ?? "", /\n1\| export function capitalize\(/);
    assert.ok(!request.body.includes(API_KEY), "the key is not a part of the question");

    const failed = await online.client.callTool(CALL);
    assert.equal(errorText(failed), "The LLM service answered with HTTP 500");
    assert.equal(received.length, 2, "it does not try again");
    assert.match(online.getStderr(), /serves/);
    await online.client.close();
    assert.ok(!JSON.stringify([good, failed, online.getStderr()]).includes(API_KEY));

    const offline = await start("--offline");
    const refused = (await offline.client.callTool(CALL)).structuredContent;
    assert.deepEqual(refused, {
      available: false,
      reason: "The server was started with --offline",
    });
    assert.equal(received.length, 2, "nothing was sent");
    // On Windows, the index cannot be deleted before.
    await offline.client.close();
    assert.ok(!offline.getStderr().includes(API_KEY));
  },
);

test("the code does not go where a redirect leads", LIMIT, async (t) => {
  const repo = copyIndexedFixture(t);
  const other = await startService(t, sendJson(COMPLETION));
  const target = `${other.env["REPO_INTEL_LLM_BASE_URL"]}/chat/completions`;
  for (const status of [301, 302, 303, 307, 308]) {
    // oxlint-disable no-await-in-loop -- One after the other, to tell them apart.
    const { env, received } = await startService(t, (response) => {
      response.writeHead(status, { location: target }).end();
    });
    const { result } = await ask(t, repo, env);
    assert.match(errorText(result), /^The LLM service could not be reached \(\w+\)$/, `${status}`);
    assert.equal(received.length, 1, `${status}`);
    // oxlint-enable no-await-in-loop
  }
  assert.equal(other.received.length, 0);
});

test("an answer over 256 KiB is refused while it is still being sent", LIMIT, async (t) => {
  const repo = copyIndexedFixture(t);
  const tooLarge = `The LLM service sent more than ${MAX_RESPONSE_BYTES} bytes`;

  const largest = await startService(t, sendJson(COMPLETION.padEnd(MAX_RESPONSE_BYTES)));
  const accepted = (await ask(t, repo, largest.env)).result.structuredContent as ExplainResult;
  assert.ok(accepted.available);

  const larger = await startService(t, sendJson(COMPLETION.padEnd(MAX_RESPONSE_BYTES + 1)));
  assert.equal(errorText((await ask(t, repo, larger.env)).result), tooLarge);

  // Would never end by itself.
  const endless = await startService(t, (response) => {
    const chunk = Buffer.alloc(64 * 1024, " ");
    const write = (): void => {
      while (!response.destroyed && response.write(chunk));
      if (!response.destroyed) response.once("drain", write);
    };
    write();
  });
  assert.equal(errorText((await ask(t, repo, endless.env)).result), tooLarge);
  await endless.abandoned;

  // What counts is the size of the text, not of what is sent.
  const packed = gzipSync(Buffer.alloc(20 * 1024 * 1024, " "));
  assert.ok(packed.length < MAX_RESPONSE_BYTES);
  const bomb = await startService(t, (response) => {
    response.writeHead(200, { "content-encoding": "gzip" }).end(packed);
  });
  assert.equal(errorText((await ask(t, repo, bomb.env)).result), tooLarge);
});

test(
  "a service that does not finish is given up, and so is one that nobody waits for",
  LIMIT,
  async (t) => {
    const repo = copyIndexedFixture(t);
    // The timer of AbortSignal.timeout() does not keep the process of the test alive.
    const alive = setInterval(() => {}, 1000);
    t.after(() => clearInterval(alive));
    const cases: Record<string, Respond> = {
      "no answer": () => {},
      "half of an answer": (response) => response.write(COMPLETION.slice(0, 20)),
    };
    for (const [name, respond] of Object.entries(cases)) {
      // oxlint-disable no-await-in-loop -- One after the other, to tell them apart.
      const { env, abandoned } = await startService(t, respond);
      const { context } = openTestContext(t, repo, { env, fetch: globalThis.fetch });
      const { signal } = new AbortController();
      await assert.rejects(
        explain(context, { question: "capitalize" }, { signal, timeoutMs: 1000 }),
        { name: "PublicError", message: "The LLM service did not answer within 1 s" },
        name,
      );
      await abandoned;

      const waiting = await startService(t, respond);
      const { context: other } = openTestContext(t, repo, {
        env: waiting.env,
        fetch: globalThis.fetch,
      });
      const controller = new AbortController();
      const asked = explain(other, { question: "capitalize" }, { signal: controller.signal });
      void waitUntil("the service is asked", () => waiting.received.length === 1).then(() =>
        controller.abort(),
      );
      await assert.rejects(
        asked,
        { name: "PublicError", message: "The request was cancelled" },
        name,
      );
      await waiting.abandoned;
      // oxlint-enable no-await-in-loop
    }
  },
);

test("a signal ends the program while it waits", SIGNAL_TEST, async (t) => {
  const { env, received, abandoned } = await startService(t, () => {});
  const child = spawn(process.execPath, [STDIO, "--repo", copyIndexedFixture(t)], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "ignore", "ignore"],
  });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  const info = { protocolVersion: "2025-06-18", capabilities: {} };
  for (const message of [
    { id: 1, method: "initialize", params: { ...info, clientInfo: { name: "raw", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: CALL },
  ]) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, ...message })}\n`);
  }
  await waitUntil("the service is asked", () => received.length === 1);
  const startedAt = performance.now();
  child.kill("SIGINT");
  assert.deepEqual(await exited, [0, null]);
  assert.ok(performance.now() - startedAt < 5000);
  await abandoned;
});

test(
  "a broken connection or a key that cannot be sent is an error without the key",
  LIMIT,
  async (t) => {
    const repo = copyIndexedFixture(t);
    const cut = await startService(t, (response) => {
      response.writeHead(200, { "content-length": "1000" }).write("{");
      setTimeout(() => response.destroy(), 50);
    });
    const { env, received } = await startService(t, sendJson(COMPLETION));
    const gone = createServer().listen(0, "127.0.0.1");
    await once(gone, "listening");
    const { port } = gone.address() as AddressInfo;
    gone.close();
    await once(gone, "close");
    const cases: [string, Record<string, string>, string][] = [
      ["the service hangs up", cut.env, "UND_ERR_SOCKET"],
      [
        "nobody answers",
        { ...env, REPO_INTEL_LLM_BASE_URL: `http://127.0.0.1:${port}/v1` },
        "ECONNREFUSED",
      ],
      // The error of `fetch` repeats the whole header.
      ["a line break in the key", { ...env, REPO_INTEL_LLM_API_KEY: `${API_KEY}\nx` }, "TypeError"],
    ];
    for (const [name, settings, code] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- One after the other, to tell them apart.
      const { result, logged } = await ask(t, repo, settings);
      assert.equal(errorText(result), `The LLM service could not be reached (${code})`, name);
      assert.ok(!JSON.stringify([result, logged]).includes(API_KEY), name);
    }
    assert.equal(received.length, 0);
  },
);
