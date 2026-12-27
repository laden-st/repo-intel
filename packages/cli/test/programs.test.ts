import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

import {
  buildIndex,
  CLI,
  copyFixture,
  createRepo,
  onCleanup,
  writeCrashingFile,
  writeRepoFile,
} from "../../core/test/helpers.ts";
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

/** Starts a program, waits until it is ready, and closes its log, as a client may do. */
async function startWithoutLog(t: TestContext, ready: RegExp, ...args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args]);
  const closed = once(child, "close");
  onCleanup(t, async () => {
    child.kill("SIGKILL");
    await closed;
  });
  const written = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    child[name].setEncoding("utf8").on("data", (chunk: string) => (written[name] += chunk));
  }
  await waitUntil(`${args[0]} has started`, () => ready.test(written.stderr));
  child.stderr.destroy();
  return { child, closed, written };
}

test("serve goes on if its log is closed", async (t) => {
  const repo = copyFixture(t);
  buildIndex(repo);
  const args = ["serve", "--repo", repo, "--port", "0", "--no-vectors"];
  const { child, written } = await startWithoutLog(t, /connect to \S+\/mcp\n/, ...args);
  const url = written.stdout.trim();
  // The answer has no details, because they are in the log.
  writeRepoFile(repo, "repo-intel.json", "{");
  for (let i = 0; i < 3; i++) {
    // oxlint-disable-next-line no-await-in-loop -- The second one shows that the first did no harm.
    const { status } = await fetch(`${url}/api/reindex`, { method: "POST" });
    assert.equal(status, 500);
  }
  assert.equal((await fetch(`${url}/api/health`)).status, 200);
  assert.equal(child.exitCode, null);
});

test("mcp goes on if its log is closed, and still ends with its client", async (t) => {
  const repo = copyFixture(t);
  buildIndex(repo);
  const args = ["mcp", "--repo", repo, "--no-vectors"];
  const { child, closed, written } = await startWithoutLog(t, /over stdio\n/, ...args);
  for (const id of [1, 2, 3]) {
    child.stdin.write(`{ "no": "message" }\n{ "jsonrpc": "2.0", "id": ${id}, "method": "ping" }\n`);
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await waitUntil(`answer ${id}`, () => written.stdout.split("\n").length === id + 1);
  }
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test("watch goes on if its log is closed, and still ends with its reader", async (t) => {
  const repo = createRepo(t, { "a.ts": "export {};\n" });
  const args = ["watch", "--repo", repo, "--no-vectors"];
  const { child, closed, written } = await startWithoutLog(t, /^Watching /m, ...args);
  for (const name of ["b", "c"]) {
    // Every such file is a line in the log, before the result.
    writeCrashingFile(repo, `${name}.ts`);
    const isListed = () => written.stdout.includes(`Not parsed: ${name}.ts: Parser crashed`);
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await waitUntil(`${name}.ts is listed`, isListed);
  }
  child.stdout.destroy();
  writeRepoFile(repo, "a.ts", "export const a = 1;\n");
  assert.deepEqual(await closed, [0, null]);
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
