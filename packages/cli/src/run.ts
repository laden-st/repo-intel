import { getHelp, parseCommandLine, UsageError } from "./args.ts";
import { runIndex } from "./commands/index.ts";
import { runQuery } from "./commands/query.ts";
import { runSearch } from "./commands/search.ts";
import { logError, writeText } from "./output.ts";

export const EXIT_OK = 0;
/** The command could not be carried out, or a citation is not valid. */
export const EXIT_FAILURE = 1;
/** The command line itself is wrong. */
export const EXIT_USAGE = 2;

/** Runs one command and returns the exit code. Only results go to stdout. */
export async function run(args: readonly string[]): Promise<number> {
  try {
    const commandLine = parseCommandLine(args);
    switch (commandLine.command) {
      case "help":
        writeText(getHelp(commandLine.topic));
        return EXIT_OK;
      case "index":
        return await runIndex(commandLine);
      case "search":
        return await runSearch(commandLine);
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
