import { execFile } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { writeRepoFile } from "../../core/test/helpers.ts";

const CLI = join(import.meta.dirname, "../src/index.ts");
/** Makes every process of the CLI fail if it uses the network or loads the embedding library. */
const GUARD = pathToFileURL(join(import.meta.dirname, "guard.ts")).href;

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI in a process of its own, without network and without any key in its environment. */
export function runCli(...args: string[]): Promise<CliResult> {
  const { PATH, Path, SystemRoot, TEMP, TMP, TMPDIR, HOME, USERPROFILE } = process.env;
  const env = { PATH, Path, SystemRoot, TEMP, TMP, TMPDIR, HOME, USERPROFILE };
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", GUARD, CLI, ...args],
      { env: { ...env, NODE_OPTIONS: `--import=${GUARD}` }, maxBuffer: 1e8 },
      (error, stdout, stderr) => {
        const code = error ? Number(error.code) : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

/** Runs a command with --json and checks its output with the schema of the command. */
export async function runJson<T>(
  schema: { parse(value: unknown): T },
  ...args: string[]
): Promise<T> {
  const { code, stdout, stderr } = await runCli(...args, "--json");
  if (code !== 0) throw new Error(`exit code ${code}: ${stderr}`);
  return schema.parse(JSON.parse(stdout));
}

/** Runs tasks with a limit, because each one starts a process. */
export async function inParallel<T>(
  items: readonly T[],
  task: (item: T) => Promise<void>,
  limit = 4,
): Promise<void> {
  const queue = [...items];
  const work = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      // oxlint-disable-next-line no-await-in-loop -- This is what limits the processes.
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: limit }, work));
}

/**
 * A file that overflows the native stack of the parser on every platform. The lines are short: a
 * single long line would be taken for minified code and never reach the parser.
 */
export function writeCrashingFile(repo: string, path: string, depth = 100_000): void {
  const braces = "{".repeat(depth) + "}".repeat(depth);
  writeRepoFile(repo, path, `${braces.match(/.{1,100}/g)?.join("\n")}\n`);
}
