import { logToStderr as log, openContext, printHelp } from "@repo-intel/mcp";

import { HELP, parseServerOptions, UsageError } from "./args.ts";
import { startServer } from "./serve.ts";
import { readUi } from "./ui.ts";

/**
 * The command `serve`. Returns the exit code if it cannot start, and otherwise 0 while the server keeps the
 * process alive.
 */
export async function runServer(args: readonly string[]): Promise<number> {
  try {
    const { help, port, corsOrigins, withUi, context: contextOptions } = parseServerOptions(args);
    if (help) {
      printHelp(HELP);
      return 0;
    }
    const ui = withUi ? readUi() : undefined;
    const context = openContext({ ...contextOptions, log });
    const server = await startServer({ context, port, corsOrigins, ui });

    let isStopping = false;
    const stop = async (): Promise<void> => {
      // A second signal does not wait for anything.
      if (isStopping) process.exit(130);
      isStopping = true;
      await server.close();
      await context.close();
      process.exit(0);
    };
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, stop);
    // Nobody has to read the address. The log has it too, so the server goes on.
    process.stdout.on("error", ({ message }) => log(`The address was not printed: ${message}`));
    process.stdout.write(`${server.url}\n`);
    log(`repo-intel serves ${context.root.path}. MCP clients connect to ${server.url}/mcp`);
    if (ui) log(`The web UI is at ${server.url}/`);
    return 0;
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
