import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

import {
  LanguageSchema,
  MAX_BATCH_SIZE,
  MAX_SEARCH_LIMIT,
  MAX_SYMBOL_LIMIT,
  parseSearchOptions,
  type SearchOptions,
} from "@repo-intel/core";

/** The command line is wrong. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

export interface CommonOptions {
  repo: string;
  /** Path of the index, if it is not the default one. */
  db: string | undefined;
  json: boolean;
}

/** How to get the embedding model. */
export interface ModelOptions {
  offline: boolean;
  cacheDir: string | undefined;
}

export interface IndexCommand extends CommonOptions, ModelOptions {
  /** `watch` does the same again and again. */
  command: "index" | "watch";
  withVectors: boolean;
  batchSize: number | undefined;
}

export interface SearchCommand extends CommonOptions, ModelOptions {
  command: "search";
  query: string;
  withVectors: boolean;
  filter: SearchOptions;
}

export type QueryCommand = CommonOptions &
  (
    | { command: "status" }
    | { command: "symbol"; query: string; limit: number | undefined }
    | { command: "deps" | "dependents"; path: string; includeTypeOnly: boolean }
    | { command: "cycles"; includeTypeOnly: boolean }
    | { command: "impact"; path: string; depth: number | undefined; includeTypeOnly: boolean }
    | { command: "export"; path: string; name: string }
    | { command: "cite"; citation: string }
  );

/** Like a query, but it also reads the working tree and asks git. */
export interface DiffCommand extends CommonOptions {
  command: "diff";
  base: string | undefined;
  depth: number | undefined;
  includeTypeOnly: boolean;
}

/** Programs that go on until they are stopped. They read their options and print their help themselves. */
export interface ProgramCommand {
  command: "serve" | "mcp";
  args: string[];
}

export type CommandName =
  | IndexCommand["command"]
  | SearchCommand["command"]
  | DiffCommand["command"]
  | QueryCommand["command"];

export type CommandLine =
  | IndexCommand
  | SearchCommand
  | DiffCommand
  | QueryCommand
  | ProgramCommand
  | { command: "help"; topic: CommandName | undefined }
  | { command: "version" };

interface CommandSpec {
  summary: string;
  /** Names of the arguments, all required. */
  args: string[];
  options: ParseArgsOptionsConfig;
  /** One line per option of this command. */
  help: string[];
}

const FLAG = { type: "boolean" } as const;
const VALUE = { type: "string" } as const;

const COMMON_OPTIONS = {
  repo: VALUE,
  db: VALUE,
  json: FLAG,
  help: { type: "boolean", short: "h" },
} as const satisfies ParseArgsOptionsConfig;

const COMMON_HELP = [
  "--repo <path>         The repository (default: .)",
  "--db <path>           The index (default: <repo>/.repo-intel/index.db)",
  "--json                Print the result as JSON",
  "-h, --help            Show this help",
];

const MODEL_HELP = [
  "--offline             Never download the embedding model",
  "--cache-dir <path>    Where the model is kept (default: ~/.cache/repo-intel/models)",
];
/** Without the separator, `parseArgs` takes such an argument for an option. */
const DASH_HELP =
  'An argument that starts with "-" goes last, after "--": search --limit 5 -- --repo';
const NO_TYPE_ONLY_HELP = "--no-type-only        Leave out imports that are erased at compile time";
const DEPTH_HELP = "--depth <n>           Follow at most this many imports";

const INDEX_SPEC = {
  args: [],
  options: { "no-vectors": FLAG, offline: FLAG, "cache-dir": VALUE, "batch-size": VALUE },
  help: [
    "--no-vectors          Do not embed anything, and do not load the model",
    ...MODEL_HELP,
    `--batch-size <n>      Chunks to embed at a time, 1 to ${MAX_BATCH_SIZE} (default: 8)`,
  ],
} satisfies Omit<CommandSpec, "summary">;

const COMMANDS: Record<CommandName, CommandSpec> = {
  index: { summary: "Scan the repository and bring the index up to date", ...INDEX_SPEC },
  watch: { summary: "Do the same after every change, until Ctrl+C", ...INDEX_SPEC },
  status: {
    summary: "Show what the index holds and what is broken",
    args: [],
    options: {},
    help: [],
  },
  search: {
    summary: "Search the code by words and, if it was embedded, by meaning",
    args: ["query"],
    options: {
      "fts-only": FLAG,
      "no-vectors": FLAG,
      offline: FLAG,
      "cache-dir": VALUE,
      limit: VALUE,
      path: VALUE,
      lang: VALUE,
    },
    help: [
      "--fts-only            Search by words only (also: --no-vectors)",
      ...MODEL_HELP,
      `--limit <n>           Number of hits, 1 to ${MAX_SEARCH_LIMIT} (default: 10)`,
      "--path <prefix>       Only files whose path starts with this, such as src/utils/",
      "--lang <language>     Only typescript, tsx, javascript or jsx",
    ],
  },
  symbol: {
    summary: "Find symbols by name or the start of a name",
    args: ["query"],
    options: { limit: VALUE },
    help: [`--limit <n>           Number of symbols, 1 to ${MAX_SYMBOL_LIMIT} (default: 50)`],
  },
  deps: {
    summary: "List what a file imports",
    args: ["path"],
    options: { "no-type-only": FLAG },
    help: [NO_TYPE_ONLY_HELP],
  },
  dependents: {
    summary: "List the files that import a file",
    args: ["path"],
    options: { "no-type-only": FLAG },
    help: [NO_TYPE_ONLY_HELP],
  },
  cycles: {
    summary: "Find files that import each other",
    args: [],
    options: { "include-type-only": FLAG },
    help: ["--include-type-only   Count imports that are erased at compile time"],
  },
  impact: {
    summary: "List every file that a change in a file can affect",
    args: ["path"],
    options: { depth: VALUE, "no-type-only": FLAG },
    help: [DEPTH_HELP, NO_TYPE_ONLY_HELP],
  },
  diff: {
    summary: "List every file that the changes since a commit of git can affect",
    args: [],
    options: { base: VALUE, depth: VALUE, "no-type-only": FLAG },
    help: [
      "--base <commit>       A branch, tag or hash. Compares with the last commit that it has in",
      "                      common with HEAD (default: HEAD, so what is not committed)",
      DEPTH_HELP,
      NO_TYPE_ONLY_HELP,
    ],
  },
  export: {
    summary: "Follow an export through re-exports to its declaration",
    args: ["path", "name"],
    options: {},
    help: [],
  },
  cite: {
    summary: "Check a citation such as src/a.ts:10-20; exits with 1 if it is not valid",
    args: ["citation"],
    options: {},
    help: [],
  },
};

const PROGRAMS: Record<ProgramCommand["command"], string> = {
  serve: "Serve the index over HTTP on this machine; --ui adds the web UI",
  mcp: "Serve the index to an MCP client over stdin and stdout",
};

export function parseCommandLine(args: readonly string[]): CommandLine {
  const [name, ...rest] = args;
  if (name === undefined || name === "--help" || name === "-h") {
    if (name === undefined) throw new UsageError("A command is needed");
    return { command: "help", topic: undefined };
  }
  if (name === "--version" || name === "-V") return { command: "version" };
  if (isProgramName(name)) return { command: name, args: rest };
  if (!isCommandName(name)) throw new UsageError(`Unknown command: ${name}`);

  const spec = COMMANDS[name];
  const { values, positionals } = parseStrictly(rest, { ...COMMON_OPTIONS, ...spec.options });
  const flag = (option: string): boolean => values[option] === true;
  const text = (option: string): string | undefined => {
    const value = values[option];
    if (value === "") throw new UsageError(`--${option} needs a value`);
    return typeof value === "string" ? value : undefined;
  };
  if (flag("help")) return { command: "help", topic: name };

  if (positionals.length !== spec.args.length) {
    const expected = spec.args.map((arg) => `<${arg}>`).join(" ") || "no arguments";
    throw new UsageError(`${name} takes ${expected}, got ${positionals.length} arguments`);
  }
  const [first = "", second = ""] = positionals;
  const common = { repo: text("repo") ?? ".", db: text("db"), json: flag("json") };
  const model = { offline: flag("offline"), cacheDir: text("cache-dir") };

  switch (name) {
    case "index":
    case "watch": {
      const batchSize = parseInteger("batch-size", text("batch-size"), MAX_BATCH_SIZE);
      return { command: name, ...common, ...model, withVectors: !flag("no-vectors"), batchSize };
    }
    case "search": {
      const filter = parseFilter(text("limit"), text("path"), text("lang"));
      const withVectors = !flag("fts-only") && !flag("no-vectors");
      return { command: name, ...common, ...model, query: first, withVectors, filter };
    }
    case "symbol": {
      const limit = parseInteger("limit", text("limit"), MAX_SYMBOL_LIMIT);
      return { command: name, ...common, query: first, limit };
    }
    case "deps":
    case "dependents":
      return { command: name, ...common, path: first, includeTypeOnly: !flag("no-type-only") };
    case "cycles":
      return { command: name, ...common, includeTypeOnly: flag("include-type-only") };
    case "impact": {
      const depth = parseInteger("depth", text("depth"), Number.MAX_SAFE_INTEGER);
      const includeTypeOnly = !flag("no-type-only");
      return { command: name, ...common, path: first, depth, includeTypeOnly };
    }
    case "diff": {
      const depth = parseInteger("depth", text("depth"), Number.MAX_SAFE_INTEGER);
      const includeTypeOnly = !flag("no-type-only");
      return { command: name, ...common, base: text("base"), depth, includeTypeOnly };
    }
    case "export":
      return { command: name, ...common, path: first, name: second };
    case "cite":
      return { command: name, ...common, citation: first };
    case "status":
      return { command: name, ...common };
  }
}

const list = (lines: readonly string[]): string => lines.map((line) => `  ${line}`).join("\n");

export function getHelp(topic: CommandName | undefined): string {
  if (topic !== undefined) {
    const { summary, args, help } = COMMANDS[topic];
    const usage = ["repo-intel", topic, ...args.map((arg) => `<${arg}>`), "[options]"].join(" ");
    const note = args.length > 0 ? `\n${DASH_HELP}\n` : "";
    return `${summary}\n\nUsage: ${usage}\n\nOptions:\n${list([...help, ...COMMON_HELP])}\n${note}`;
  }
  const commands = Object.entries(COMMANDS).map(([name, { summary, args }]) => {
    const usage = [name, ...args.map((arg) => `<${arg}>`)].join(" ");
    return `${usage.padEnd(22)}${summary}`;
  });
  const programs = Object.entries(PROGRAMS).map(([name, summary]) => name.padEnd(22) + summary);
  return `Usage: repo-intel <command> [options]

Commands:
${list(commands)}

Programs that run until they are stopped, with options of their own:
${list(programs)}

Options of every other command:
${list(COMMON_HELP)}

Instead of a command:
  -V, --version         Show the version

${DASH_HELP}
Paths are relative to the repository. Run "repo-intel <command> --help" for more options.
Exit codes: 0 done, 1 failed or citation not valid, 2 wrong usage, 130 interrupted.
`;
}

function isProgramName(name: string): name is ProgramCommand["command"] {
  return Object.hasOwn(PROGRAMS, name);
}

function isCommandName(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

function parseStrictly(args: string[], options: ParseArgsOptionsConfig) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function parseInteger(option: string, text: string | undefined, max: number): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < 1 || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? "a positive integer" : `from 1 to ${max}`;
    throw new UsageError(`--${option} must be ${range}, got ${text}`);
  }
  return value;
}

/** Checks the options with the rules of the search itself, before an index is opened. */
function parseFilter(
  limitText: string | undefined,
  pathPrefix: string | undefined,
  languageText: string | undefined,
): SearchOptions {
  const limit = parseInteger("limit", limitText, MAX_SEARCH_LIMIT);
  const language = LanguageSchema.optional().safeParse(languageText);
  if (!language.success) {
    throw new UsageError(
      `--lang must be ${LanguageSchema.options.join(", ")}, got ${languageText}`,
    );
  }
  const filter: SearchOptions = {
    ...(limit !== undefined && { limit }),
    ...(pathPrefix !== undefined && { pathPrefix }),
    ...(language.data !== undefined && { language: language.data }),
  };
  try {
    parseSearchOptions(filter);
  } catch (error) {
    throw new UsageError(`--path: ${(error as Error).message}`);
  }
  return filter;
}
