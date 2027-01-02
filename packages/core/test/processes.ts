// For tests that send signals to a program. Not for Windows, where a signal ends a process at once.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { Database } from "../src/index.ts";
import { createTempDirectory, GUARD, writeRepoFile } from "./helpers.ts";

/** For every test that sends one. If a program does not end, its test must. */
export const SIGNAL_TEST = {
  skip: process.platform === "win32" && "On Windows, a signal ends a process at once",
  timeout: 60_000,
};

const DEADLINE_MS = 20_000;

const HOLD = pathToFileURL(join(import.meta.dirname, "hold.ts")).href;

export interface Ending {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface Program {
  pid: number;
  /** What it has written to stdout so far. */
  written(): string;
  /** Everything that it writes to stderr, when it has ended. */
  stderr: Promise<string>;
  exited: Promise<Ending>;
  isRunning(): boolean;
  /** Sends a signal to the program alone. */
  kill(signal: NodeJS.Signals): void;
  /** Sends a signal to it and to all that it has started, as Ctrl+C in a terminal does. */
  killGroup(signal: NodeJS.Signals): void;
  /** Whether it, or something that it has started, is still there. */
  hasProcesses(): boolean;
  /** Waits until `hold.ts` holds the process that scans. Only with `isHeld`. */
  waitForHold(): Promise<void>;
}

export interface ProgramOptions {
  env?: Record<string, string>;
  /** Makes a scan of `writeManyFiles()` stop in the middle and wait for a signal, see `hold.ts`. */
  isHeld?: boolean;
}

/** Starts a program of this repository without network, in a process group of its own. */
export function startProgram(
  t: TestContext,
  main: string,
  args: readonly string[],
  { env = {}, isHeld = false }: ProgramOptions = {},
): Program {
  const marker = isHeld ? join(createTempDirectory(t), "held") : undefined;
  const imports = marker ? [GUARD, HOLD] : [GUARD];
  const child = spawn(process.execPath, [main, ...args], {
    detached: true,
    stdio: "pipe",
    env: {
      ...process.env,
      ...env,
      NODE_OPTIONS: imports.map((url) => `--import=${url}`).join(" "),
      ...(marker && { REPO_INTEL_HOLD_MARKER: marker }),
    },
  });
  const { pid } = child;
  assert.ok(pid);
  let written = "";
  child.stdout.on("data", (chunk: Buffer) => (written += chunk.toString()));
  const exited = once(child, "close").then(([code, signal]) => ({ code, signal }) as Ending);
  const killGroup = (signal: NodeJS.Signals | 0): boolean => {
    try {
      return process.kill(-pid, signal);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ESRCH") return false;
      // What macOS says about processes that have ended, but not been waited for yet.
      if (code === "EPERM") return true;
      throw error;
    }
  };
  // Also a process that was stopped in the middle of its work.
  t.after(() => void killGroup("SIGKILL"));
  return {
    pid,
    written: () => written,
    stderr: text(child.stderr),
    exited,
    isRunning: () => child.exitCode === null && child.signalCode === null,
    kill: (signal) => void child.kill(signal),
    killGroup: (signal) => void killGroup(signal),
    hasProcesses: () => killGroup(0),
    async waitForHold() {
      assert.ok(marker, "The program was started without isHeld");
      await waitUntil("the scan is held", () => existsSync(marker));
    },
  };
}

/** Waits until something is true, and fails if that takes too long. */
export async function waitUntil(what: string, isTrue: () => boolean): Promise<void> {
  const startedAt = performance.now();
  while (!isTrue()) {
    assert.ok(performance.now() - startedAt < DEADLINE_MS, `Waited too long: ${what}`);
    // oxlint-disable-next-line no-await-in-loop -- This is what waits.
    await sleep(10);
  }
}

/** The process that scans for a program. */
export function findScanner({ pid }: Pick<Program, "pid">): number {
  const found = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  const [scanner, ...others] = found.trim().split("\n").map(Number);
  assert.ok(scanner && others.length === 0, found);
  return scanner;
}

/** Many more than `hold.ts` lets a scan store, so that an interrupted one is easy to tell. */
export const MANY = 1500;

export function writeManyFiles(repo: string): void {
  for (let i = 0; i < MANY; i++) {
    const source = `import { x${i + 1} } from "./f${i + 1}.ts";\nexport const x${i} = 1;\n`;
    writeRepoFile(repo, `src/many/f${i}.ts`, source);
  }
}

/** The number of files that are in an index for good. The program may be creating it at this moment. */
export function countStored(location: string, pathPrefix = ""): number {
  if (!existsSync(location)) return 0;
  const db = new Database(location, { readOnly: true, timeout: 5000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'files'").get()) return 0;
    const count = db.prepare("SELECT count(*) AS files FROM files WHERE substr(path, 1, ?) = ?");
    return Number(count.get(pathPrefix.length, pathPrefix)?.["files"]);
  } finally {
    db.close();
  }
}
