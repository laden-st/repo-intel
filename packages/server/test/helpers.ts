import { request, type IncomingHttpHeaders } from "node:http";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";

import { ApiErrorSchema, type ApiError } from "@repo-intel/core";
import type { ContextOptions } from "@repo-intel/mcp";

import { copyIndexedFixture, openTestContext } from "../../mcp/test/helpers.ts";
import { startServer, type RunningServer } from "../src/serve.ts";
import type { Ui } from "../src/ui.ts";

export interface TestServer {
  repo: string;
  server: RunningServer;
  /** What the server would have written to stderr. */
  logged: string[];
}

/** Starts a server on a free port, for a copy of the fixture unless another repository is given. */
export async function startTestServer(
  t: TestContext,
  {
    repo = copyIndexedFixture(t),
    corsOrigins = [],
    ui,
    ...options
  }: Partial<ContextOptions> & { repo?: string; corsOrigins?: string[]; ui?: Ui } = {},
): Promise<TestServer> {
  const { context, logged } = openTestContext(t, repo, { vectors: false, ...options });
  const server = await startServer({ context, port: 0, corsOrigins, ui });
  t.after(() => server.close());
  return { repo, server, logged };
}

export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface Call {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Waits for the answer without having said that this was the whole body. */
  isUnfinished?: boolean;
}

/** Sends a request with exactly these headers: `fetch` does not let its caller choose the host. */
export function send(
  { port }: Pick<RunningServer, "port">,
  path: string,
  { method = "GET", headers = {}, body = "", isUnfinished = false }: Call = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, path, method, headers }, (response) => {
      text(response).then(
        (content) =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: content }),
        reject,
      );
    });
    sent.on("error", reject);
    if (isUnfinished) sent.write(body);
    else sent.end(body);
  });
}

/** Asks the API and checks the answer with the schema of the route. */
export async function get<T>(
  server: Pick<RunningServer, "port">,
  schema: { parse(value: unknown): T },
  path: string,
): Promise<T> {
  const { status, body } = await send(server, path);
  if (status !== 200) throw new Error(`${path}: ${status} ${body}`);
  return schema.parse(JSON.parse(body));
}

export function errorOf({ body }: Answer): ApiError["error"] {
  return ApiErrorSchema.parse(JSON.parse(body)).error;
}

/** Where a path goes into a query. */
export const encode = encodeURIComponent;
