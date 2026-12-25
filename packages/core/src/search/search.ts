import {
  LanguageSchema,
  RepoPathSchema,
  SearchResultSchema,
  type Language,
  type SearchHit,
  type SearchResult,
  type VectorStatus,
} from "../contracts.ts";
import { assertLimit } from "../db/limits.ts";
import type { Database } from "../db/sqlite.ts";
import { withSnapshot } from "../db/transaction.ts";
import {
  isSameSpace,
  isUsableVector,
  MAX_NEIGHBORS,
  readEmbeddingSpace,
  toVectorBlob,
} from "../db/vector.ts";
import { PathError } from "../fs/paths.ts";
import type { Embedder } from "./embedder.ts";
import { toFtsExpression, toQueryTerms } from "./terms.ts";

export const MAX_SEARCH_LIMIT = 100;
/** The usual constant of reciprocal rank fusion: how fast the weight of a rank falls. */
const RRF_K = 60;
/** Results taken from each source before they are combined. */
const MIN_CANDIDATES = 50;
const CANDIDATES_PER_HIT = 4;
const SNIPPET_LINES = 6;

/** Relevance of a word in the symbol name, in the path and in the text. */
const COLUMN_WEIGHTS = "8.0, 3.0, 1.0";

export interface SearchOptions {
  /** From 1 to 100. Default: 10. */
  limit?: number;
  /** Only files whose path starts with this text, such as `src/utils/`. */
  pathPrefix?: string;
  language?: Language;
}

export interface HybridSearchOptions extends SearchOptions {
  /** From `openDatabase()`. */
  vectors: VectorStatus;
  /** The one that `embedPendingChunks()` was called with. */
  embedder?: Embedder;
}

/** Full-text search. Any query is allowed; words that are not found do not exclude a result. */
export function searchCode(db: Database, query: string, options: SearchOptions = {}): SearchResult {
  const vectorReason = "The search was made without vectors";
  return withSnapshot(db, () => combine(db, query, options, { vectorReason }));
}

/**
 * Full-text and vector search, combined by reciprocal rank fusion. Without usable vectors it is a
 * full-text search that says why.
 */
export async function searchCodeHybrid(
  db: Database,
  query: string,
  { vectors, embedder, ...options }: HybridSearchOptions,
): Promise<SearchResult> {
  // Checked first, so that a wrong call does not cost an embedding.
  parseSearchOptions(options);
  const queryVector = await embedQuery(db, query, vectors, embedder);
  // A scan may delete a chunk between finding and reading it.
  return withSnapshot(db, () => combine(db, query, options, queryVector));
}

type QueryVector = { vector: Float32Array } | { vector?: never; vectorReason: string };

async function embedQuery(
  db: Database,
  query: string,
  vectors: VectorStatus,
  embedder: Embedder | undefined,
): Promise<QueryVector> {
  if (vectors.vectorMode !== "available") return { vectorReason: vectors.reason };
  const problem = findSpaceProblem(db, embedder);
  if (problem !== undefined) return { vectorReason: problem };
  if (!embedder) return { vectorReason: "No embedder was given" };
  if (query.trim() === "") return { vectorReason: "The query is empty" };

  let vector: Float32Array | undefined;
  try {
    [vector] = await embedder.embed([query]);
  } catch (error) {
    return { vectorReason: `The query could not be embedded: ${String(error)}` };
  }
  if (!vector || vector.length !== embedder.dimensions || !isUsableVector(vector)) {
    return { vectorReason: `${embedder.model} returned no usable vector for the query` };
  }
  // Another process may have switched the model during the await.
  const lateProblem = findSpaceProblem(db, embedder);
  return lateProblem === undefined ? { vector } : { vectorReason: lateProblem };
}

function findSpaceProblem(db: Database, embedder: Embedder | undefined): string | undefined {
  const space = readEmbeddingSpace(db);
  const hasVectors = db.prepare("SELECT 1 FROM chunks WHERE embed_status = 'done' LIMIT 1").get();
  if (!space || !hasVectors) return "No chunk has been embedded yet";
  if (!embedder || isSameSpace(space, embedder)) return undefined;
  return `The index has vectors of ${space.model} (${space.dtype}), not of ${embedder.model} (${embedder.dtype})`;
}

function combine(
  db: Database,
  query: string,
  options: SearchOptions,
  { vector, ...rest }: QueryVector,
): SearchResult {
  const { limit, filter } = parseSearchOptions(options);
  const terms = toQueryTerms(query);
  const candidates = Math.min(Math.max(limit * CANDIDATES_PER_HIT, MIN_CANDIDATES), MAX_NEIGHBORS);
  const byText = terms.length === 0 ? [] : findByText(db, terms, filter, candidates);
  const byVector = vector ? findByVector(db, vector, filter, candidates) : [];

  const scores = new Map<number, Pick<SearchHit, "score" | "matchedBy">>();
  for (const [index, id] of byText.entries()) {
    scores.set(id, { score: 1 / (RRF_K + index + 1), matchedBy: "fts" });
  }
  for (const [index, id] of byVector.entries()) {
    const other = scores.get(id)?.score;
    const score = 1 / (RRF_K + index + 1);
    if (other === undefined) scores.set(id, { score, matchedBy: "vector" });
    else scores.set(id, { score: score + other, matchedBy: "both" });
  }

  // Equal scores keep the order of the sources, text first, so the result is always the same.
  const best = [...scores].toSorted(([, a], [, b]) => b.score - a.score).slice(0, limit);
  const select = db.prepare(
    `SELECT path, start_line, end_line, name, text
     FROM chunks JOIN files ON files.id = file_id
     WHERE chunks.id = ?`,
  );
  const hits = best.map(([id, { score, matchedBy }]) => {
    const row = select.get(id);
    return {
      path: row?.["path"],
      startLine: row?.["start_line"],
      endLine: row?.["end_line"],
      symbolName: row?.["name"],
      score,
      matchedBy,
      snippet: toSnippet(String(row?.["text"]), terms),
    };
  });
  return SearchResultSchema.parse({ mode: vector ? "hybrid" : "fts-only", ...rest, hits });
}

interface Filter {
  pathPrefix: string;
  /** Null for any. */
  language: Language | null;
}

const FILTER_SQL = `substr(files.path, 1, length(:pathPrefix)) = :pathPrefix
       AND (:language IS NULL OR files.language = :language)`;

function findByText(
  db: Database,
  terms: readonly string[],
  filter: Filter,
  limit: number,
): number[] {
  return db
    .prepare(
      `SELECT chunks.id
       FROM chunks_fts
       JOIN chunks ON chunks.id = chunks_fts.rowid
       JOIN files ON files.id = file_id
       WHERE chunks_fts MATCH :expression AND ${FILTER_SQL}
       ORDER BY bm25(chunks_fts, ${COLUMN_WEIGHTS}), chunks.id
       LIMIT :limit`,
    )
    .all({ expression: toFtsExpression(terms), ...filter, limit })
    .map((row) => Number(row["id"]));
}

/** The filter applies before the nearest neighbors are chosen, so it cannot leave too few. */
function findByVector(db: Database, vector: Float32Array, filter: Filter, limit: number): number[] {
  return db
    .prepare(
      `SELECT rowid AS id
       FROM chunks_vec
       WHERE embedding MATCH :vector AND k = :k AND rowid IN (
         SELECT chunks.id FROM chunks JOIN files ON files.id = file_id WHERE ${FILTER_SQL}
       )
       ORDER BY distance`,
    )
    .all({ vector: toVectorBlob(vector), k: BigInt(limit), ...filter })
    .map((row) => Number(row["id"]));
}

/** Throws for an invalid option. Exported to check options before an index is opened. */
export function parseSearchOptions({ limit = 10, pathPrefix = "", language }: SearchOptions): {
  limit: number;
  filter: Filter;
} {
  assertLimit(limit, MAX_SEARCH_LIMIT);
  return {
    limit,
    filter: {
      pathPrefix: normalizePrefix(pathPrefix),
      language: language === undefined ? null : LanguageSchema.parse(language),
    },
  };
}

function normalizePrefix(pathPrefix: string): string {
  const normalized = pathPrefix.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (normalized === "" || normalized === ".") return "";
  // A final slash is allowed: it limits the search to one directory.
  if (!RepoPathSchema.safeParse(normalized.replace(/\/$/, "")).success) {
    throw new PathError("INVALID", pathPrefix);
  }
  return normalized;
}

/** The lines around the one that contains the most words of the query. */
function toSnippet(text: string, terms: readonly string[]): string {
  const lines = text.split("\n");
  let bestLine = 0;
  let bestCount = 0;
  for (const [index, line] of lines.entries()) {
    const lowerCased = line.toLowerCase();
    const count = terms.filter((term) => lowerCased.includes(term)).length;
    if (count > bestCount) [bestLine, bestCount] = [index, count];
  }
  const start = Math.max(0, Math.min(bestLine - 1, lines.length - SNIPPET_LINES));
  return lines.slice(start, start + SNIPPET_LINES).join("\n");
}
