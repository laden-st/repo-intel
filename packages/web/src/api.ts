import {
  CitationResultSchema,
  CodeSymbolSchema,
  DependencyGraphSchema,
  ExportResolutionSchema,
  FileDependencySchema,
  FileDependentSchema,
  ImpactedFileSchema,
  ImportCycleSchema,
  IndexResultSchema,
  IndexStatusSchema,
  SearchResultSchema,
  type Language,
} from "@repo-intel/core/contracts";

import { toContractError, toRequestError, toUnreachable } from "./lib/errors.ts";

/** Zod schemas of `@repo-intel/core`. */
interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: Error };
}

type Query = Record<string, string | number | boolean | undefined>;

export interface SearchRequest {
  query: string;
  pathPrefix?: string | undefined;
  language?: Language | undefined;
  limit?: number | undefined;
  ftsOnly?: boolean | undefined;
}

async function request<T>(
  schema: Schema<T>,
  path: string,
  query: Query,
  init: RequestInit,
): Promise<T> {
  const values = Object.entries(query).flatMap(([name, value]) =>
    value === undefined ? [] : [[name, String(value)]],
  );
  const search = values.length > 0 ? `?${new URLSearchParams(values).toString()}` : "";
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`/api/${path}${search}`, init);
    body = await response.json();
  } catch (error) {
    // Whoever aborted knows why.
    if (init.signal?.aborted) throw init.signal.reason;
    throw toUnreachable(error);
  }
  if (!response.ok) throw toRequestError(response.status, body);
  const answer = schema.safeParse(body);
  if (!answer.success) throw toContractError(answer.error);
  return answer.data;
}

function get<T>(schema: Schema<T>, path: string, query: Query, signal: AbortSignal): Promise<T> {
  return request(schema, path, query, { signal });
}

/** The HTTP API of `repo-intel-server`. Answers are checked; every failure is a `RequestError`. */
export const api = {
  status: (signal: AbortSignal) => get(IndexStatusSchema, "status", {}, signal),

  graph: (includeTypeOnly: boolean, signal: AbortSignal) =>
    get(DependencyGraphSchema, "graph", { includeTypeOnly }, signal),

  cycles: (includeTypeOnly: boolean, signal: AbortSignal) =>
    get(ImportCycleSchema.array(), "cycles", { includeTypeOnly }, signal),

  dependencies: (path: string, includeTypeOnly: boolean, signal: AbortSignal) =>
    get(FileDependencySchema.array(), "deps", { path, includeTypeOnly }, signal),

  dependents: (path: string, includeTypeOnly: boolean, signal: AbortSignal) =>
    get(FileDependentSchema.array(), "dependents", { path, includeTypeOnly }, signal),

  /** Without a depth, every import is followed. */
  impact: (
    path: string,
    depth: number | undefined,
    includeTypeOnly: boolean,
    signal: AbortSignal,
  ) => get(ImpactedFileSchema.array(), "impact", { path, depth, includeTypeOnly }, signal),

  resolveExport: (path: string, name: string, signal: AbortSignal) =>
    get(ExportResolutionSchema, "export", { path, name }, signal),

  search: ({ query, pathPrefix, language, limit, ftsOnly }: SearchRequest, signal: AbortSignal) =>
    get(
      SearchResultSchema,
      "search",
      { q: query, path: pathPrefix, lang: language, limit, ftsOnly },
      signal,
    ),

  symbols: (query: string, limit: number, signal: AbortSignal) =>
    get(CodeSymbolSchema.array(), "symbols", { q: query, limit }, signal),

  cite: (value: string, signal: AbortSignal) =>
    get(CitationResultSchema, "cite", { value }, signal),

  /** Answers when the index is up to date, which can take minutes. */
  reindex: (noVectors: boolean) =>
    request(
      IndexResultSchema,
      "reindex",
      {},
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ noVectors }),
      },
    ),
};
