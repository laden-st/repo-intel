// The package as a user gets it: packed, installed into an empty directory outside of this repository, and run.
// Node.js strips no types in node_modules, so a forgotten `.ts` shows only here.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { before, test, type TestContext } from "node:test";
import { promisify } from "node:util";

import { VERSION } from "../packages/core/src/version.ts";
import { createGitRepo } from "../packages/core/test/git-repo.ts";
import {
  copyFixture,
  createTempDirectory,
  onCleanup,
  writeCrashingFile,
  writeRepoFile,
} from "../packages/core/test/helpers.ts";
import { waitUntil } from "../packages/core/test/processes.ts";
import { UI_FILES } from "../packages/server/src/ui.ts";
import { send } from "../packages/server/test/helpers.ts";

const run = promisify(execFile);
const BUILT = join(import.meta.dirname, "../dist/npm");
const LIMIT = { timeout: 120_000 };

let directory: string;
let installed: string;
let main: string;

/** On Windows, pnpm is a script, which only a shell can start. None of the arguments is from outside. */
const pnpm = (cwd: string, command: string) =>
  run(`pnpm ${command}`, { cwd, shell: true, maxBuffer: 1e8 });
const cli = (...args: string[]) => run(process.execPath, [main, ...args], { cwd: directory });

before(
  async (t) => {
    directory = createTempDirectory(t as TestContext);
    const tarball = join(directory, "package.tgz");
    await pnpm(BUILT, `pack --out "${tarball}"`);
    writeFileSync(join(directory, "package.json"), '{ "private": true }\n');
    // What was downloaded for this repository is enough. The scripts of two dependencies are not needed.
    await pnpm(directory, `add --prefer-offline --ignore-scripts "${tarball}"`);
    installed = join(directory, "node_modules/@laden-st/repo-intel");
    main = join(installed, "lib/cli/src/index.js");
  },
  { timeout: 300_000 },
);

test("the package holds JavaScript, the page and the licenses, and no source or test", () => {
  const files = globSync("**/*", { cwd: installed, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(installed.length + 1))
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !path.startsWith("node_modules/"));
  const page = UI_FILES.map(({ file }) => `lib/web/dist/${file}`);
  const other = ["LICENSE", "README.md", "THIRD_PARTY_NOTICES", "package.json"];
  for (const path of [...page, ...other]) assert.ok(files.includes(path), path);
  const code = files.filter((path) => !page.includes(path) && !other.includes(path));
  for (const path of code) assert.match(path, /^lib\/(core|mcp|server|cli)\/src\/[\w/-]+\.js$/);

  const notices = readFileSync(join(installed, "THIRD_PARTY_NOTICES"), "utf8");
  assert.match(notices, /Eclipse Public License - v 2\.0/);
  assert.match(notices, /https:\/\/github\.com\/kieler\/elkjs\/tree\/\d/);
  assert.match(notices, /lodash: Copyright OpenJS Foundation/);
  const script = readFileSync(join(installed, "lib/web/dist/assets/index.js"), "utf8");
  for (const author of ["Engelschall", "Gaetan Renaudeau", "Koen Bok"]) {
    assert.ok(script.includes(author), `the notice of ${author} is in the page`);
  }
});

test("--version and -V tell the version of the installed package", LIMIT, async () => {
  const { version } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  const answers = await Promise.all([cli("--version"), cli("-V")]);
  for (const { stdout } of answers) assert.equal(stdout, `repo-intel ${version}\n`);
});

test("index, search and the command itself work", LIMIT, async (t) => {
  const repo = copyFixture(t);
  // The process that scans is started again after this one.
  writeCrashingFile(repo, "src/deep.ts");
  const index = await cli("index", "--repo", repo, "--no-vectors");
  assert.match(index.stdout, /^Indexed 24 files/);
  assert.match(index.stderr, /The parser crashed on src\/deep\.ts/);
  const search = await cli("search", "capitalize", "--repo", repo, "--fts-only");
  assert.match(search.stdout, /^src\/utils\/strings\.ts:1-3 {2}capitalize/);
  // As it is found in PATH.
  const { stdout } = await pnpm(directory, `exec repo-intel status --repo "${repo}"`);
  assert.match(stdout, /^Files: 24, /m);
});

test("watch, diff and repo-intel.json work", LIMIT, async (t) => {
  const { path: repo } = createGitRepo(t, {
    "a.ts": "export const a = 1;\n",
    "b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
    "old/c.ts": 'import "../b.ts";\n',
    "repo-intel.json": '{ "exclude": ["old/"] }',
  });
  const watch = spawn(process.execPath, [main, "watch", "--repo", repo, "--no-vectors"], {
    cwd: directory,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(watch, "close");
  onCleanup(t, async () => {
    watch.kill("SIGKILL");
    await closed;
  });
  const written = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    watch[name].setEncoding("utf8").on("data", (chunk: string) => (written[name] += chunk));
  }
  await waitUntil("it watches", () => /^Watching /m.test(written.stderr));
  assert.match(written.stdout, /^Indexed 2 files .*\nSkipped: .*\b1 ignored\b/);

  writeRepoFile(repo, "a.ts", "export const a = 2;\n");
  writeRepoFile(repo, "d.ts", 'import "./b.ts";\n');
  await waitUntil("the new file is indexed", () => written.stdout.includes("Indexed 3 files"));
  const diff = await cli("diff", "--repo", repo);
  const [, ...lines] = diff.stdout.split("\n");
  assert.deepEqual(lines, ["M  a.ts", "A  d.ts", "", "Can be affected:", "1  b.ts", ""]);

  writeRepoFile(repo, "repo-intel.json", '{ "exclude": [] }');
  await waitUntil("nothing is left out", () => written.stdout.includes("Indexed 4 files"));
});

test("serve --ui answers with the page and the API", LIMIT, async (t) => {
  const repo = copyFixture(t);
  await cli("index", "--repo", repo, "--no-vectors");
  const child = spawn(process.execPath, [main, "serve", "--ui", "--repo", repo, "--port", "0"], {
    cwd: directory,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = once(child, "close");
  try {
    const [line] = (await once(child.stdout, "data")) as [Buffer];
    const server = { port: Number(new URL(line.toString().trim()).port) };
    await Promise.all(
      UI_FILES.map(async ({ route, file, type }) => {
        const answer = await send(server, route);
        assert.deepEqual([answer.status, answer.headers["content-type"]], [200, type], route);
        assert.equal(answer.body, readFileSync(join(BUILT, "lib/web/dist", file), "utf8"));
      }),
    );
    const health = await send(server, "/api/health");
    assert.deepEqual(JSON.parse(health.body), { ok: true, version: VERSION });
    const reindex = await send(server, "/api/reindex", {
      method: "POST",
      body: '{"noVectors":true}',
    });
    assert.equal(reindex.status, 200, reindex.body);
    const foreign = await send(server, "/", { headers: { host: "evil.com" } });
    assert.equal(foreign.status, 403);
  } finally {
    // Before the directories are removed: it works in one of them.
    child.kill();
    await exited;
  }
});

test("mcp answers over stdin and stdout", LIMIT, async (t) => {
  const repo = copyFixture(t);
  await cli("index", "--repo", repo, "--no-vectors");
  const child = spawn(process.execPath, [main, "mcp", "--repo", repo, "--no-vectors"], {
    cwd: directory,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(child, "close");
  const info = { protocolVersion: "2025-06-18", capabilities: {} };
  const clientInfo = { name: "raw", version: "1" };
  const call = { name: "find_symbol", arguments: { query: "capitalize" } };
  for (const message of [
    { id: 1, method: "initialize", params: { ...info, clientInfo } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: call },
  ]) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }
  let answers = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    answers += chunk.toString().split("\n").length - 1;
    if (answers === 2) child.stdin.end();
  });
  const lines = (await text(child.stdout)).trimEnd().split("\n");
  assert.deepEqual(await exited, [0, null]);
  const [hello = "", found = ""] = lines;
  assert.equal(JSON.parse(hello).result.serverInfo.version, VERSION);
  assert.equal(JSON.parse(found).result.structuredContent.symbols[0].path, "src/utils/strings.ts");
});

test("the build says what is missing instead of making half a package", () => {
  assert.equal(existsSync(join(BUILT, "lib/web/dist/licenses.json")), false);
  const manifest = JSON.parse(readFileSync(join(BUILT, "package.json"), "utf8"));
  assert.equal("private" in manifest, false, "npm refuses to publish a private package");
  assert.deepEqual(manifest.publishConfig, { access: "public" });
  for (const version of Object.values(manifest.dependencies)) assert.match(String(version), /^\d/);
});
