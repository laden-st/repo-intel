import type { TestContext } from "node:test";

import {
  Client,
  StreamableHTTPClientTransport,
  type VersionNegotiationMode,
} from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";

import { buildIndex, copyFixture, onCleanup } from "../../core/test/helpers.ts";
import {
  createRepoIntelMcpServer,
  openContext,
  type ContextOptions,
  type RepoIntelContext,
} from "../src/index.ts";

/** The protocol with an `initialize` handshake, and the current one. */
export const PROTOCOLS = {
  "2025-11-25": "legacy",
  "2026-07-28": { pin: "2026-07-28" },
} as const satisfies Record<string, VersionNegotiationMode>;

/** A throwaway copy of the fixture with an index. */
export function copyIndexedFixture(t: TestContext): string {
  const repo = copyFixture(t);
  buildIndex(repo);
  return repo;
}

export interface TestContextResult {
  context: RepoIntelContext;
  /** What the server would have written to stderr. */
  logged: string[];
}

/** Without a key in the environment, and with a `fetch` that fails the test. */
export function openTestContext(
  t: TestContext,
  repoRoot: string,
  options: Partial<ContextOptions> = {},
): TestContextResult {
  const logged: string[] = [];
  const context = openContext({
    repoRoot,
    env: {},
    fetch: () => Promise.reject(new Error("A test must not use the network")),
    log: (message) => void logged.push(message),
    ...options,
  });
  onCleanup(t, () => void context.close());
  return { context, logged };
}

/** Connects a real client to a server in this process, over HTTP requests that never leave it. */
export async function connectClient(
  t: TestContext,
  context: RepoIntelContext,
  mode: VersionNegotiationMode = "legacy",
): Promise<Client> {
  const handler = createMcpHandler(() => createRepoIntelMcpServer(context));
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

/** The text of a result that has to be an error. */
export function errorText(result: { isError?: boolean | undefined; content?: unknown }): string {
  const [block] = result.content as { text?: string }[];
  if (result.isError !== true) throw new Error(`Not an error: ${block?.text}`);
  return block?.text ?? "";
}
