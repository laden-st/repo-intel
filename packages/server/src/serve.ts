import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { RepoIntelContext } from "@repo-intel/mcp";
import { serve } from "@hono/node-server";

import { createApp } from "./app.ts";

/** The only address that the server ever listens on. It is not an option. */
export const HOST = "127.0.0.1";

export interface ServerOptions {
  context: RepoIntelContext;
  /** 0 for any free port. */
  port: number;
  corsOrigins?: readonly string[];
}

export interface RunningServer {
  port: number;
  url: string;
  /** Stops at once: open requests are ended and a running reindex is aborted. */
  close(): Promise<void>;
}

/** Rejects if the port is in use. */
export async function startServer({
  context,
  port: wantedPort,
  corsOrigins = [],
}: ServerOptions): Promise<RunningServer> {
  const controller = new AbortController();
  let port = wantedPort;
  const app = createApp({ context, getPort: () => port, corsOrigins, signal: controller.signal });
  const listening = Promise.withResolvers<AddressInfo>();
  const server = serve(
    { fetch: app.fetch, hostname: HOST, port: wantedPort },
    listening.resolve,
  ) as Server;
  server.once("error", listening.reject);
  ({ port } = await listening.promise);

  return {
    port,
    url: `http://${HOST}:${port}`,
    async close() {
      controller.abort();
      const closed = new Promise((resolve) => server.close(resolve));
      await app.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
