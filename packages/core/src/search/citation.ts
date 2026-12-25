import {
  CitationInputSchema,
  CitationResultSchema,
  RepoPathSchema,
  type CitationInput,
  type CitationResult,
} from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import { isDeniedPath } from "../fs/policy.ts";

const CITATION = /^(?<path>[^\r\n]+):(?<start>\d{1,9})(?:-(?<end>\d{1,9}))?$/;

/**
 * Checks a citation, typically one written by a language model, against the index. It does not read
 * the file: the lines are right for the version that was scanned last.
 */
export function validateCitation(db: Database, input: CitationInput): CitationResult {
  return CitationResultSchema.parse(check(db, input));
}

function check(db: Database, input: CitationInput): CitationResult {
  const range = parseCitation(input);
  if (!range) return refuse("INVALID_FORMAT", "Expected path:line or path:line-end");

  const { startLine, endLine } = range;
  const path = range.path.replaceAll("\\", "/");
  // Also refuses a colon, which names a drive or an NTFS stream such as `.env::$DATA`.
  if (!RepoPathSchema.safeParse(path).success || path.includes(":")) {
    return refuse("INVALID_PATH", "The path must be relative to the repository root");
  }
  if (isDeniedPath(path)) return refuse("DENIED", "The path is never indexed or returned");

  const row = db.prepare("SELECT line_count FROM files WHERE path = ?").get(path);
  if (!row) return refuse("NOT_INDEXED", "The path is not in the index");
  if (startLine < 1 || endLine < startLine) {
    return refuse("INVALID_RANGE", `Lines ${startLine}-${endLine} are not a valid range`);
  }
  const lineCount = Number(row["line_count"]);
  if (endLine > lineCount) {
    return refuse("OUT_OF_RANGE", `Line ${endLine} is after the last line, ${lineCount}`);
  }
  return { valid: true, path, startLine, endLine };
}

function parseCitation(
  input: CitationInput,
): { path: string; startLine: number; endLine: number } | undefined {
  // The input can come straight from a model, whatever its declared type.
  const parsed = CitationInputSchema.safeParse(input);
  if (!parsed.success) return undefined;
  if (typeof parsed.data !== "string") return parsed.data;

  const groups = CITATION.exec(parsed.data)?.groups;
  if (groups?.["path"] === undefined) return undefined;
  const startLine = Number(groups["start"]);
  return { path: groups["path"], startLine, endLine: Number(groups["end"] ?? startLine) };
}

function refuse(
  code: Extract<CitationResult, { valid: false }>["code"],
  reason: string,
): CitationResult {
  return { valid: false, code, reason };
}
