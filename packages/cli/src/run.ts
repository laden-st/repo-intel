import { VERSION } from "@repo-intel/core";

import { getHelp, parseCommandLine, UsageError } from "./args.ts";
import { runDiff } from "./commands/diff.ts";
import { runIndex } from "./commands/index.ts";
import { runQuery } from "./commands/query.ts";
import { runSearch } from "./commands/search.ts";
import { runWatch } from "./commands/watch.ts";
import { endWithReader, goOnWithoutLog, logError, writeText } from "./output.ts";

export const EXIT_OK = 0;
/** The command could not be carried out, or a citation is not valid. */
export const EXIT_FAILURE = 1;
/** The command line itself is wrong. */
export const EXIT_USAGE = 2;

/** Runs one command and returns the exit code. Only results go to stdout. */
export async function run(args: readonly string[]): Promise<number> {
  goOnWithoutLog();
  try {
    const commandLine = parseCommandLine(args);
    // The two programs go on, or stop in their own way.
    if (!("args" in commandLine)) endWithReader();
    switch (commandLine.command) {
      case "help":
        writeText(getHelp(commandLine.topic));
        return EXIT_OK;
      case "version":
        writeText(`repo-intel ${VERSION}`);
        return EXIT_OK;
      case "index":
        return await runIndex(commandLine);
      case "watch":
        return await runWatch(commandLine);
      case "search":
        return await runSearch(commandLine);
      case "diff":
        return await runDiff(commandLine);
      // Loaded only here: no other command should wait for the HTTP server and the MCP library.
      case "serve": {
        const { runServer } = await import("@repo-intel/server");
        return await runServer(commandLine.args);
      }
      case "mcp": {
        const { runMcp } = await import("@repo-intel/mcp");
        return runMcp(commandLine.args);
      }
      default:
        return runQuery(commandLine);
    }
  } catch (error) {
    logError(error instanceof Error ? error.message : String(error));
    if (!(error instanceof UsageError)) return EXIT_FAILURE;
    logError('Run "repo-intel --help" for the usage.');
    return EXIT_USAGE;
  }
}
