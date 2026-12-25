import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

import { Client, JSONRPC_VERSION } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SearchResultSchema } from "@repo-intel/core";

import { copyFixture, GUARD } from "../../core/test/helpers.ts";
import { copyIndexedFixture, PROTOCOLS } from "./helpers.ts";

const STDIO = join(import.meta.dirname, "../src/stdio.ts");
/** Writes with console.log() while the server runs, as a careless library would. */
const NOISE = `data:text/javascript,setInterval(() => console.log("noise"), 20).unref()`;

function start(...args: string[]) {
  const child = spawn(process.execPath, ["--import", GUARD, "--import", NOISE, STDIO, ...args], {
    stdio: "pipe",
  });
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

test("clients of both protocols can start it", async (t) => {
  const repo = copyIndexedFixture(t);
  await Promise.all(
    Object.entries(PROTOCOLS).map(async ([version, mode]) => {
      const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", GUARD, STDIO, "--repo", repo],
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
  assert.match(await help.stdout, /^Usage: repo-intel-mcp \[options\]$/m);
  assert.doesNotMatch(await help.stderr, /Usage/);
  assert.equal(existsSync(join(repo, ".repo-intel")), false);
});

test("SIGTERM ends it in an orderly way", async (t) => {
  if (process.platform === "win32") return t.skip("On Windows, a signal ends a process at once");
  const { child, exited, stderr } = start("--repo", copyIndexedFixture(t));
  child.stderr.once("data", () => child.kill("SIGTERM"));
  assert.equal(await exited, 0);
  assert.match(await stderr, /serves/);
});
