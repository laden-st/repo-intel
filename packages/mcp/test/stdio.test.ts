import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Client, JSONRPC_VERSION } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  embedPendingChunks,
  openDatabase,
  SearchResultSchema,
  TRANSFORMERS_SPACE,
} from "@repo-intel/core";

import {
  buildIndex,
  CLI,
  copyFixture,
  createFakeEmbedder,
  createTempDirectory,
  GUARD,
  writeRepoFile,
} from "../../core/test/helpers.ts";
import { SIGNAL_TEST, waitUntil } from "../../core/test/processes.ts";
import { copyIndexedFixture, PROTOCOLS } from "./helpers.ts";

/** Writes with console.log() while the server runs, as a careless library would. */
const NOISE = `data:text/javascript,setInterval(() => console.log("noise"), 20).unref()`;

function start(...args: string[]) {
  const child = spawn(
    process.execPath,
    ["--import", GUARD, "--import", NOISE, CLI, "mcp", ...args],
    {
      stdio: "pipe",
    },
  );
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, exited, stdout: text(child.stdout), stderr: text(child.stderr) };
}

test("stdout holds the protocol alone, and the end of stdin ends the process", async (t) => {
  const { child, exited, stdout, stderr } = start("--repo", copyIndexedFixture(t), "--no-vectors");
  const messages = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "raw", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "find_cycles", arguments: {} } },
    { id: 4, method: "resources/read", params: { uri: "repo-intel://status" } },
    { id: 5, method: "tools/call", params: { name: "search_code", arguments: { query: "add" } } },
  ];
  for (const message of messages) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, ...message })}\n`);
  }
  // Requests that are not answered when stdin ends are dropped.
  let answers = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    answers += chunk.toString().split("\n").length - 1;
    if (answers === 5) setTimeout(() => child.stdin.end(), 100);
  });
  assert.equal(await exited, 0);

  const lines = (await stdout).trimEnd().split("\n");
  const responses = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(responses.map(({ id }) => id).toSorted(), [1, 2, 3, 4, 5]);
  for (const response of responses) {
    assert.equal(response["jsonrpc"], JSONRPC_VERSION);
    assert.ok("result" in response, JSON.stringify(response));
  }
  const log = await stderr;
  assert.match(log, /^repo-intel serves .* over stdio$/m);
  assert.match(log, /^noise$/m, "what a library prints goes to stderr");
  assert.doesNotMatch(log, /GUARD/);
});

test("a client that closes only its end of stdout ends the process as well", async (t) => {
  const repo = copyIndexedFixture(t);
  const child = spawn(process.execPath, [CLI, "mcp", "--repo", repo, "--no-vectors"]);
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  const stderr = text(child.stderr);
  await once(child.stderr, "readable");
  child.stdout.destroy();
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: 1, method: "ping" })}\n`);
  assert.deepEqual(await exited, [0, null]);
  // It has noticed, and did not just end.
  assert.match(await stderr, /^MCP error: /m);
});

test("clients of both protocols can start it", async (t) => {
  const repo = copyIndexedFixture(t);
  await Promise.all(
    Object.entries(PROTOCOLS).map(async ([version, mode]) => {
      const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", GUARD, CLI, "mcp", "--repo", repo],
        stderr: "ignore",
      });
      await client.connect(transport);
      t.after(() => client.close());
      assert.equal(client.getNegotiatedProtocolVersion(), version);
      assert.equal((await client.listTools()).tools.length, 6);
      const call = { name: "search_code", arguments: { query: "capitalize" } };
      const { structuredContent } = await client.callTool(call);
      assert.ok(SearchResultSchema.parse(structuredContent).hits.length > 0);
      await client.close();
    }),
  );
});

async function fails(args: string[], code: number, message: RegExp): Promise<void> {
  const { exited, stdout, stderr } = start(...args);
  assert.equal(await exited, code, args.join(" "));
  assert.equal(await stdout, "");
  assert.match(await stderr, message);
}

test("says why it cannot start, on stderr, and does not create an index", async (t) => {
  const repo = copyFixture(t);
  await Promise.all([
    fails(["--repo", repo], 1, /^error: There is no index at .* Run "repo-intel index" first$/m),
    fails(["--repo", join(repo, "missing")], 1, /^error: Path does not exist/m),
    // What is not from this program cannot control the terminal.
    fails(["--\u001B[31mred"], 2, /^error: Unknown option '--\\u001b\[31mred'/m),
    fails(["--unknown"], 2, /^error: Unknown option '--unknown'/m),
    fails(["--db", ""], 2, /^error: --db needs a value$/m),
  ]);
  const help = start("--help");
  assert.equal(await help.exited, 0);
  assert.match(await help.stdout, /^Usage: repo-intel mcp \[options\]$/m);
  assert.doesNotMatch(await help.stderr, /Usage/);
  assert.equal(existsSync(join(repo, ".repo-intel")), false);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} ends it in an orderly way`, SIGNAL_TEST, async (t) => {
    const { child, exited, stderr } = start("--repo", copyIndexedFixture(t));
    // Otherwise a program that does not end would hold up the run after the deadline.
    t.after(() => child.kill("SIGKILL"));
    child.stderr.once("data", () => child.kill(signal));
    assert.equal(await exited, 0);
    assert.match(await stderr, /serves/);
  });
}

/** Takes the place of the embedding library, and is busy with loading for ever. */
const STUCK_LIBRARY = `process.stderr.write("LOADING\\n"); setInterval(() => {}, 1000); await new Promise(() => {});
export const env = {}, pipeline = undefined;`;
const STUCK = `import { registerHooks } from "node:module";
const url = "data:text/javascript," + ${JSON.stringify(encodeURIComponent(STUCK_LIBRARY))};
registerHooks({
  resolve: (name, context, next) =>
    name === "@huggingface/transformers" ? { url, shortCircuit: true } : next(name, context),
});`;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} after SIGINT does not wait for the model`, SIGNAL_TEST, async (t) => {
    const repo = copyFixture(t);
    const { db, vectors } = openDatabase(buildIndex(repo));
    await embedPendingChunks({
      db,
      vectors,
      embedder: createFakeEmbedder(TRANSFORMERS_SPACE.model),
    });
    db.close();
    // As far as the program can tell, the model is there.
    const cacheDir = createTempDirectory(t);
    const files = ["config.json", "tokenizer.json", "tokenizer_config.json"];
    for (const file of [...files, "onnx/model_quantized.onnx"]) {
      writeRepoFile(join(cacheDir, ...TRANSFORMERS_SPACE.model.split("@")), file, "{}");
    }

    const stuck = `data:text/javascript,${encodeURIComponent(STUCK)}`;
    const args = ["--import", stuck, CLI, "mcp", "--repo", repo, "--cache-dir", cacheDir];
    const child = spawn(process.execPath, args, { stdio: "pipe" });
    t.after(() => child.kill("SIGKILL"));
    const exited = once(child, "exit");
    let log = "";
    child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
    child.stdout.resume();
    const info = { protocolVersion: "2025-06-18", capabilities: {} };
    const search = { name: "search_code", arguments: { query: "capitalize" } };
    for (const message of [
      {
        id: 1,
        method: "initialize",
        params: { ...info, clientInfo: { name: "raw", version: "1" } },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: search },
    ]) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: JSONRPC_VERSION, ...message })}\n`);
    }
    await waitUntil("the model is being loaded", () => log.includes("LOADING"));
    child.kill("SIGINT");
    await sleep(300);
    assert.equal(child.exitCode, null, "the first signal waits, so that nothing is cut off");
    child.kill(signal);
    assert.deepEqual(await exited, [130, null]);
  });
}
