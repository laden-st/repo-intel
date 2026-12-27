import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { promisify } from "node:util";

import { buildIndex, CLI, copyFixture } from "../../core/test/helpers.ts";
import { waitUntil } from "../../core/test/processes.ts";
import { parseCommandLine } from "../src/args.ts";
import { inParallel, runCli } from "./helpers.ts";

test("serve and mcp get their options as they were written", () => {
  const args = ["--repo", "r", "--", "--help"];
  assert.deepEqual(parseCommandLine(["serve", ...args]), { command: "serve", args });
  assert.deepEqual(parseCommandLine(["mcp", "--help"]), { command: "mcp", args: ["--help"] });
});

test("serve and mcp say how they are used, and why they do not start", async (t) => {
  const repo = copyFixture(t);
  await inParallel(["serve", "mcp"], async (name) => {
    const help = await runCli(name, "--help");
    assert.deepEqual([help.code, help.stderr], [0, ""]);
    assert.match(help.stdout, new RegExp(`^Usage: repo-intel ${name} \\[options\\]$`, "m"));

    const wrong = await runCli(name, "--limit", "5");
    assert.deepEqual([wrong.code, wrong.stdout], [2, ""]);
    assert.match(wrong.stderr, /^error: Unknown option '--limit'/);
    const missing = await runCli(name, "--repo", repo);
    assert.deepEqual([missing.code, missing.stdout], [1, ""]);
    assert.match(missing.stderr, /^error: There is no index at /);
  });
  const shared = await runCli("serve", "--repo", repo, "--host", "0.0.0.0");
  assert.deepEqual([shared.code, shared.stdout], [2, ""]);
});

test("nobody has to read what serve and mcp print", async (t) => {
  const repo = copyFixture(t);
  buildIndex(repo);
  const args = [CLI, "serve", "--repo", repo, "--port", "0", "--no-vectors"];
  const server = spawn(process.execPath, args);
  const exited = once(server, "exit");
  try {
    server.stdout.destroy();
    // Read to the end, because the server also says here that nobody has read its address.
    let log = "";
    server.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
    await waitUntil("it serves", () => /connect to \S+\/mcp\n/.test(log));
    const [, url] = /connect to (\S+)\/mcp/.exec(log) ?? [];
    assert.equal((await fetch(`${url}/api/health`)).status, 200);
  } finally {
    server.kill();
    await exited;
  }
  await inParallel(["serve", "mcp"], async (name) => {
    const help = spawn(process.execPath, [CLI, name, "--help"]);
    help.stdout.destroy();
    let log = "";
    help.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
    assert.deepEqual([...(await once(help, "close")), log], [0, null, ""], name);
  });
});

/** Ends the program as soon as it loads something that only the two servers need. */
const NO_SERVERS = `import { registerHooks } from "node:module";
registerHooks({ resolve(name, context, next) {
  if (/^(hono|@hono|@modelcontextprotocol|@repo-intel.(server|mcp))/.test(name)) {
    process.stderr.write("LOADED " + name);
    process.exit(98);
  }
  return next(name, context);
} });`;

test("no other command loads the HTTP server or the MCP library", async () => {
  const hook = `data:text/javascript,${encodeURIComponent(NO_SERVERS)}`;
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["--import", hook, CLI, ...args]);
  // The other commands are loaded together, before the first argument is looked at.
  assert.equal((await run("--help")).stderr, "");
  await inParallel(["serve", "mcp"], async (name) => {
    await assert.rejects(run(name, "--help"), { code: 98, stderr: /^LOADED @repo-intel/ });
  });
});
