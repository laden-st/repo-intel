import { Console } from "node:console";

import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { openContext, type RepoIntelContext } from "./context.ts";
import { logToStderr as log } from "./errors.ts";
import {
  CONTEXT_HELP,
  ENVIRONMENT_HELP,
  parseServeOptions,
  printHelp,
  UsageError,
} from "./options.ts";
import { createRepoIntelMcpServer } from "./server.ts";

const HELP = `Serves the index of a repository to an MCP client over stdin and stdout.
Create the index first, with "repo-intel index".

Usage: repo-intel mcp [options]

Options:
${CONTEXT_HELP}

${ENVIRONMENT_HELP}
`;

/**
 * The command `mcp`. Returns the exit code if it cannot start, and otherwise 0 while the connection keeps the
 * process alive.
 */
export function runMcp(args: readonly string[]): number {
  // stdout belongs to the protocol. A library that calls console.log() would break the connection.
  globalThis.console = new Console(process.stderr);

  let context: RepoIntelContext;
  try {
    const options = parseServeOptions(args);
    if (options.help) {
      // The protocol has not started, so this is like any other program.
      printHelp(HELP);
      return 0;
    }
    context = openContext({ ...options.context, log });
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof UsageError ? 2 : 1;
  }

  // Serves clients of the current protocol and of the one with an `initialize` handshake.
  const connection = serveStdio(() => createRepoIntelMcpServer(context), {
    onerror: (error) => log(`MCP error: ${error.message}`),
  });
  let isStopping = false;
  const stop = async (): Promise<void> => {
    if (isStopping) return;
    isStopping = true;
    await connection.close();
    await context.close();
    // A request to a language model could keep the process alive for another minute.
    process.exit(0);
  };
  const interrupt = (): Promise<void> => {
    // A second signal does not wait for anything.
    if (isStopping) process.exit(130);
    return stop();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, interrupt);
  // The client is gone.
  process.stdin.once("end", stop).once("close", stop);
  log(`repo-intel serves ${context.root.path} over stdio`);
  return 0;
}
