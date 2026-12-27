import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  findImportCycles,
  findSymbols,
  getDependencyGraph,
  getFileDependencies,
  getFileDependents,
  getImpactRadius,
  getIndexStatus,
  LanguageSchema,
  resolveExportChain,
  resolveInRepo,
  updateIndex,
  validateCitation,
  VERSION,
  type IndexResult,
} from "@repo-intel/core";
import { createRepoIntelMcpServer, searchIndex, type RepoIntelContext } from "@repo-intel/mcp";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import * as z from "zod";

import { handleError, HttpError, parseInput } from "./errors.ts";
import { addSecurityHeaders, allowOrigins, refuseForeignRequests } from "./security.ts";
import { allowPage, serveUi, type Ui } from "./ui.ts";

const MAX_BODY_BYTES = 1024 * 1024;

export interface AppOptions {
  context: RepoIntelContext;
  /** The port that the server listens on. It can be known only after the app was made. */
  getPort: () => number;
  /** Origins of web pages that may use this server, such as `http://localhost:5173`. */
  corsOrigins?: readonly string[];
  /** The page, if it is wanted. */
  ui?: Ui | undefined;
  /** Aborts a running reindex. */
  signal: AbortSignal;
}

export interface App {
  fetch: (request: Request) => Response | Promise<Response>;
  /** Ends open MCP requests and waits for a running reindex. */
  close(): Promise<void>;
}

const FlagSchema = z.enum(["true", "false"]).transform((value) => value === "true");
const IntegerSchema = z
  .string()
  .regex(/^\d{1,15}$/, "Expected a positive integer")
  .transform(Number);
const TextSchema = z.string().min(1);

const ReindexSchema = z.strictObject({ noVectors: z.boolean().default(false) });

/** The HTTP API, the MCP endpoint and, if it is given, the page, without a socket. */
export function createApp({ context, getPort, corsOrigins = [], ui, signal }: AppOptions): App {
  const { root, reader, log } = context;
  const app = new Hono();

  app.onError(handleError(log));
  app.notFound(() => {
    throw new HttpError(404, "UNKNOWN_ROUTE", "There is nothing here");
  });
  if (ui) allowPage(app);
  app.use(addSecurityHeaders());
  app.use(async (c, next) => {
    await next();
    // Answers hold source code. Set last, because the MCP handler makes a response of its own.
    c.header("Cache-Control", "no-store");
  });
  app.use(refuseForeignRequests(getPort, corsOrigins));
  if (corsOrigins.length > 0) app.use(allowOrigins(corsOrigins));
  app.use(
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        throw new HttpError(413, "TOO_LARGE", `A body can have at most ${MAX_BODY_BYTES} bytes`);
      },
    }),
  );

  if (ui) serveUi(app, ui);

  // One server object for each request, all with the same context. Clients of the protocol before
  // 2026-07-28 are served too, which is the default of `legacy`.
  const mcp = createMcpHandler(() => createRepoIntelMcpServer(context), {
    onerror: (error) => log(`MCP error: ${error.message}`),
  });
  app.all("/mcp", (c) => mcp.fetch(c.req.raw));

  app.get("/api/health", (c) => {
    readQuery(c, {});
    return c.json({ ok: true, version: VERSION });
  });

  app.get("/api/status", (c) => {
    readQuery(c, {});
    return c.json(reader.read(({ db, vectors }) => getIndexStatus(db, vectors)));
  });

  app.get("/api/search", async (c) => {
    const { q, limit, path, lang, ftsOnly } = readQuery(c, {
      q: z.string(),
      limit: IntegerSchema.optional(),
      path: z.string().optional(),
      lang: LanguageSchema.optional(),
      ftsOnly: FlagSchema.optional(),
    });
    const result = await searchIndex(context, q, {
      ftsOnly,
      ...(limit !== undefined && { limit }),
      ...(path !== undefined && { pathPrefix: path }),
      ...(lang !== undefined && { language: lang }),
    });
    return c.json(result);
  });

  app.get("/api/symbols", (c) => {
    const { q, limit } = readQuery(c, { q: z.string(), limit: IntegerSchema.optional() });
    const options = limit === undefined ? {} : { limit };
    return c.json(reader.read(({ db }) => findSymbols(db, q, options)));
  });

  app.get("/api/graph", (c) => {
    const { includeTypeOnly = true } = readQuery(c, { includeTypeOnly: FlagSchema.optional() });
    return c.json(reader.read(({ db }) => getDependencyGraph(db, { includeTypeOnly })));
  });

  app.get("/api/cycles", (c) => {
    const { includeTypeOnly = false } = readQuery(c, { includeTypeOnly: FlagSchema.optional() });
    return c.json(reader.read(({ db }) => findImportCycles(db, { includeTypeOnly })));
  });

  const fileQuery = { path: TextSchema, includeTypeOnly: FlagSchema.optional() };

  app.get("/api/deps", (c) => {
    const { path: input, includeTypeOnly = true } = readQuery(c, fileQuery);
    const { path } = resolveInRepo(root, input);
    return c.json(reader.read(({ db }) => getFileDependencies(db, path, { includeTypeOnly })));
  });

  app.get("/api/dependents", (c) => {
    const { path: input, includeTypeOnly = true } = readQuery(c, fileQuery);
    const { path } = resolveInRepo(root, input);
    return c.json(reader.read(({ db }) => getFileDependents(db, path, { includeTypeOnly })));
  });

  app.get("/api/impact", (c) => {
    const query = readQuery(c, { ...fileQuery, depth: IntegerSchema.optional() });
    const { depth, includeTypeOnly = true } = query;
    const { path } = resolveInRepo(root, query.path);
    return c.json(reader.read(({ db }) => getImpactRadius(db, path, depth, { includeTypeOnly })));
  });

  app.get("/api/export", (c) => {
    const { path: input, name } = readQuery(c, { path: TextSchema, name: TextSchema });
    const { path } = resolveInRepo(root, input);
    return c.json(reader.read(({ db }) => resolveExportChain(db, path, name)));
  });

  app.get("/api/cite", (c) => {
    const { value } = readQuery(c, { value: z.string() });
    return c.json(reader.read(({ db }) => validateCitation(db, value)));
  });

  /** The reindex that is running. A second one would do the same work and compete for the index. */
  let reindexing: Promise<IndexResult> | undefined;
  app.post("/api/reindex", async (c) => {
    readQuery(c, {});
    const { noVectors } = parseReindexBody(await c.req.text());
    if (reindexing) {
      throw new HttpError(409, "REINDEX_RUNNING", "Another reindex has not finished yet");
    }
    reindexing = updateIndex({
      root,
      dbPath: context.dbPath,
      signal,
      loadEmbedder: noVectors ? undefined : context.loadEmbedder,
      log,
    });
    try {
      const result = await reindexing;
      reader.reopen();
      return c.json(result);
    } finally {
      reindexing = undefined;
    }
  });

  return {
    fetch: (request) => app.fetch(request),
    async close() {
      await mcp.close();
      // Whoever asked for it gets the error.
      await reindexing?.catch(() => undefined);
    },
  };
}

/** Reads the query string. Unknown names are refused, because a typo would otherwise go unnoticed. */
function readQuery<T extends z.ZodRawShape>(c: Context, shape: T) {
  return parseInput(z.strictObject(shape), c.req.query());
}

function parseReindexBody(body: string): z.infer<typeof ReindexSchema> {
  let value: unknown = {};
  try {
    if (body !== "") value = JSON.parse(body);
  } catch {
    throw new HttpError(400, "BAD_REQUEST", "The body is not valid JSON");
  }
  return parseInput(ReindexSchema, value);
}
