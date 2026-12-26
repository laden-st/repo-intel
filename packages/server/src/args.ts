import {
  CONTEXT_HELP,
  ENVIRONMENT_HELP,
  parseServeOptions,
  UsageError,
  type ContextOptions,
} from "@repo-intel/mcp";

import { isLoopbackOrigin } from "./security.ts";
import { HOST } from "./serve.ts";

export { UsageError };

/** Not assigned by IANA. See ADR 36. */
const DEFAULT_PORT = 4783;
const MAX_PORT = 65_535;

export const HELP = `Serves the index of a repository over HTTP, to programs on this machine only.
Create the index first, with "repo-intel index".

Usage: repo-intel serve [options]

Options:
  --ui                  Also serve the web UI, which needs nothing else
  --port <n>            Port on ${HOST}, 0 for any free one (default: ${DEFAULT_PORT})
  --cors-origin <url>   A web page on this machine that may use the server, such as
                        http://localhost:5173. Can be given several times
${CONTEXT_HELP}

${ENVIRONMENT_HELP}

The address is printed to stdout. The API is under /api, MCP under /mcp.
`;

export interface ServerCommand {
  help: boolean;
  port: number;
  corsOrigins: string[];
  withUi: boolean;
  context: Omit<ContextOptions, "log">;
}

export function parseServerOptions(args: readonly string[]): ServerCommand {
  // --host is known only to say why there is none.
  const values = ["port", "cors-origin", "host"];
  const { help, context, more, flags } = parseServeOptions(args, values, ["ui"]);
  const { port = [], "cors-origin": corsOrigins = [], host = [] } = more;
  if (host.some((name) => name !== HOST)) {
    throw new UsageError(
      `The server only listens on ${HOST}; there is no way to open it to others`,
    );
  }
  for (const origin of corsOrigins) {
    if (!isLoopbackOrigin(origin)) {
      throw new UsageError(
        `--cors-origin must be an origin on this machine such as http://localhost:5173, got ${origin}`,
      );
    }
  }
  // The last one counts, but a wrong one does not go unnoticed.
  const lastPort = port.map(parsePort).at(-1) ?? DEFAULT_PORT;
  return { help, context, corsOrigins, withUi: flags.has("ui"), port: lastPort };
}

function parsePort(text: string): number {
  const port = Number(text);
  if (!/^\d{1,5}$/.test(text) || port > MAX_PORT) {
    throw new UsageError(`--port must be from 0 to ${MAX_PORT}, got ${text}`);
  }
  return port;
}
