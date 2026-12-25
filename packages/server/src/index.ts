#!/usr/bin/env node
import { logToStderr as log, openContext } from "@repo-intel/mcp";

import { HELP, parseServerOptions, UsageError } from "./args.ts";
import { startServer } from "./serve.ts";

process.exitCode = await start(process.argv.slice(2));

async function start(args: readonly string[]): Promise<number> {
  try {
    const { help, port, corsOrigins, context: contextOptions } = parseServerOptions(args);
    if (help) {
      process.stdout.write(HELP);
      return 0;
    }
    const context = openContext({ ...contextOptions, log });
    const server = await startServer({ context, port, corsOrigins });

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
    process.stdout.write(`${server.url}\n`);
    log(`repo-intel serves ${context.root.path}. MCP clients connect to ${server.url}/mcp`);
    return 0;
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
