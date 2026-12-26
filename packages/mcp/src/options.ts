import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

import type { ContextOptions } from "./context.ts";

/** The command line is wrong. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

const FLAG = { type: "boolean" } as const;
const VALUE = { type: "string" } as const;

/** Options of every program that serves an index. */
const CONTEXT_OPTIONS = {
  repo: VALUE,
  db: VALUE,
  "no-vectors": FLAG,
  offline: FLAG,
  "cache-dir": VALUE,
  help: { type: "boolean", short: "h" },
} as const satisfies ParseArgsOptionsConfig;

export const CONTEXT_HELP = `  --repo <path>         The repository (default: .)
  --db <path>           The index (default: <repo>/.repo-intel/index.db)
  --no-vectors          Search by words only
  --offline             Never use the network: explain_with_llm is off, even with a key
  --cache-dir <path>    Where the embedding model is kept (default: ~/.cache/repo-intel/models)
  -h, --help            Show this help`;

export const ENVIRONMENT_HELP = `Environment, only for explain_with_llm (any OpenAI-compatible service):
  REPO_INTEL_LLM_API_KEY, REPO_INTEL_LLM_BASE_URL, REPO_INTEL_LLM_MODEL`;

export function printHelp(help: string): void {
  // A reader such as `head` may close the pipe early. That is not an error.
  process.stdout.on("error", () => process.exit());
  process.stdout.write(help);
}

export interface ServeOptions {
  help: boolean;
  context: Omit<ContextOptions, "log">;
  /** Values of the options in `more`. */
  more: Record<string, string[]>;
  /** Those of `moreFlags` that were given. */
  flags: ReadonlySet<string>;
}

/** Reads the command line. `more` names further options, which can be given several times. */
export function parseServeOptions(
  args: readonly string[],
  more: readonly string[] = [],
  moreFlags: readonly string[] = [],
): ServeOptions {
  const own: ParseArgsOptionsConfig = {};
  for (const name of more) own[name] = { ...VALUE, multiple: true };
  for (const name of moreFlags) own[name] = FLAG;
  let values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  try {
    ({ values } = parseArgs({ args: [...args], options: { ...CONTEXT_OPTIONS, ...own } }));
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const textOf = (name: string): string | undefined => {
    const value = values[name];
    if (value === "") throw new UsageError(`--${name} needs a value`);
    return typeof value === "string" ? value : undefined;
  };
  return {
    help: values["help"] === true,
    context: {
      repoRoot: textOf("repo") ?? ".",
      dbPath: textOf("db"),
      vectors: values["no-vectors"] !== true,
      offline: values["offline"] === true,
      cacheDir: textOf("cache-dir"),
    },
    more: Object.fromEntries(more.map((name) => [name, [values[name] ?? []].flat().map(String)])),
    flags: new Set(moreFlags.filter((name) => values[name] === true)),
  };
}
