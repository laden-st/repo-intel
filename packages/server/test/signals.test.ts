import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { buildIndex } from "../../core/test/helpers.ts";
import {
  countStored,
  findScanner,
  MANY,
  SIGNAL_TEST,
  startProgram,
  waitUntil,
  writeManyFiles,
} from "../../core/test/processes.ts";
import { copyIndexedFixture } from "../../mcp/test/helpers.ts";
import { errorOf, send } from "./helpers.ts";

const SERVER = join(import.meta.dirname, "../src/index.ts");

async function startServer(t: TestContext) {
  const repo = copyIndexedFixture(t);
  const args = ["--repo", repo, "--port", "0", "--no-vectors"];
  const program = startProgram(t, SERVER, args);
  await waitUntil("the address is printed", () => program.written().endsWith("\n"));
  const port = Number(new URL(program.written().trim()).port);
  return { repo, program, port };
}

/** Starts a reindex that takes some seconds, and waits until a part of it is stored. */
async function startReindex({ repo, port }: { repo: string; port: number }) {
  writeManyFiles(repo);
  const location = join(repo, ".repo-intel/index.db");
  const answer = send({ port }, "/api/reindex", { method: "POST" }).catch((error: Error) => error);
  await waitUntil("something is stored", () => countStored(location, "src/many/") > 0);
  return { answer, location };
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} ends the server, whoever is connected`, SIGNAL_TEST, async (t) => {
    const { program, port } = await startServer(t);
    const idle = connect(port, "127.0.0.1");
    t.after(() => idle.destroy());
    await once(idle, "connect");
    program.kill(signal);
    assert.deepEqual(await program.exited, { code: 0, signal: null });
    await assert.rejects(send({ port }, "/api/health"), { code: "ECONNREFUSED" });
  });

  test(`${signal} ends a running reindex as well`, SIGNAL_TEST, async (t) => {
    const { repo, program, port } = await startServer(t);
    const { answer, location } = await startReindex({ repo, port });
    if (signal === "SIGINT") program.killGroup(signal);
    else program.kill(signal);
    assert.deepEqual(await program.exited, { code: 0, signal: null });
    assert.equal(program.hasProcesses(), false, "it ends after all that it has started");
    const outcome = await answer;
    // The answer may still get out before the connection is closed.
    if (!(outcome instanceof Error)) assert.equal(errorOf(outcome).code, "STOPPING");

    const stored = countStored(location, "src/many/");
    assert.ok(stored > 0 && stored < MANY, `${stored} files were stored`);
    buildIndex(repo);
    assert.equal(countStored(location, "src/many/"), MANY);
  });

  test(`${signal} after SIGINT does not wait for a reindex`, SIGNAL_TEST, async (t) => {
    const { repo, program, port } = await startServer(t);
    const { answer } = await startReindex({ repo, port });
    // It cannot end now, like one that is stuck in the system.
    const scanner = findScanner(program);
    process.kill(scanner, "SIGSTOP");
    program.kill("SIGINT");
    await sleep(300);
    assert.ok(program.isRunning(), "the first signal waits, so that nothing is left behind");
    program.kill(signal);
    await waitUntil("the server has ended", () => !program.isRunning());
    assert.ok((await answer) instanceof Error);

    // The first signal had already told it to end.
    process.kill(scanner, "SIGCONT");
    assert.deepEqual(await program.exited, { code: 130, signal: null });
    await waitUntil("the process that scans has ended", () => !program.hasProcesses());
  });
}
