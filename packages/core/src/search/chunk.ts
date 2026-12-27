import { createHash } from "node:crypto";

import type { ParsedSymbol } from "../ast/symbols.ts";
import type { ChunkKind, SymbolKind } from "../contracts.ts";

/**
 * `all-MiniLM-L6-v2` is meant for about 256 tokens, and the tokenizer cuts everything after 512
 * without a word. In real code, chunks of this size have 230 tokens in the median and 430 in the 99th
 * percentile, context included.
 */
const TARGET_CHARS = 800;
const MAX_CHARS = 1000;
const OVERLAP_CHARS = 120;
/** Declarations below this size that are not functions or types with members share a chunk. */
const SMALL_CHARS = 200;
const MAX_CONTEXT_PART = 160;

/** Part of every hash: change it when the same text should be embedded again. */
const CHUNK_FORMAT = "1";

const SMALL_KINDS = new Set<SymbolKind>(["const", "variable", "type", "default"]);

export interface Chunk {
  kind: ChunkKind;
  /** Of the only symbol in the chunk, with its class or namespace: `Report.add`. */
  name: string | null;
  /** Every symbol declared in the chunk; empty for a later part of a large symbol. */
  declares: string[];
  /** Position of that symbol in the list passed to `chunkFile()`. */
  symbolIndex: number | null;
  /** Where the text comes from: path and symbols. Searched and embedded with the text. */
  context: string;
  /** Source lines as they are, except for line ends. */
  text: string;
  startLine: number;
  endLine: number;
  /** Identifies context and text: chunks with equal hashes have equal embeddings. */
  contentHash: string;
}

interface Owner {
  index: number;
  symbol: ParsedSymbol;
  startLine: number;
  endLine: number;
  members: Owner[];
}

interface LineRange {
  startLine: number;
  endLine: number;
}

interface Piece extends LineRange {
  owners: Owner[];
}

/**
 * Splits a file into chunks that cover every line with a word in it. A function, class or interface
 * gets its own chunk, a large class one per member, and a large function overlapping windows. Small
 * neighbors such as imports and constants are put together.
 */
export function chunkFile(path: string, source: string, symbols: readonly ParsedSymbol[]): Chunk[] {
  const text = createLineText(source);
  if (text.lineCount === 0) return [];

  const everything = { startLine: 1, endLine: text.lineCount };
  const pieces = splitByOwner(text, everything, nest(symbols))
    .map((piece): Piece => {
      const { startLine, endLine } = text.trim(piece);
      return { startLine, endLine, owners: piece.owners };
    })
    .filter((piece) => /[\p{L}\p{N}]/u.test(text.of(piece)));

  const groups = joinSmall(text, pieces);
  return groups.flatMap((group) => {
    const isWholeFile = groups.length === 1 && group.owners.length === 0;
    return toChunks(path, text, group, isWholeFile);
  });
}

/** Arranges symbols by the lines they cover, including their JSDoc. */
function nest(symbols: readonly ParsedSymbol[]): Owner[] {
  const roots: Owner[] = [];
  const open: Owner[] = [];
  const owners = symbols
    .map((symbol, index) => ({
      index,
      symbol,
      startLine: symbol.docStartLine,
      endLine: symbol.endLine,
      members: [],
    }))
    .toSorted((a, b) => a.startLine - b.startLine || b.endLine - a.endLine || a.index - b.index);

  for (const owner of owners) {
    while ((open.at(-1)?.endLine ?? Infinity) < owner.startLine) open.pop();
    while (open.length > 0 && (open.at(-1)?.endLine ?? 0) < owner.endLine) open.pop();
    // The lines belong to the first one. Without this, thousands of functions in one line would be nested
    // as deeply, one in the other.
    const outer = open.at(-1);
    if (outer?.startLine === owner.startLine && outer.endLine === owner.endLine) continue;
    const siblings = outer?.members ?? roots;
    // Two declarations can share a line. It belongs to the first one.
    const startLine = Math.max(owner.startLine, (siblings.at(-1)?.endLine ?? 0) + 1);
    if (startLine > owner.endLine) continue;
    const placed: Owner = { ...owner, startLine };
    siblings.push(placed);
    open.push(placed);
  }
  return roots;
}

/** One piece per owner, and one for each gap between them. */
function splitByOwner(
  text: LineText,
  { startLine, endLine }: LineRange,
  members: readonly Owner[],
  owner?: Owner,
): Piece[] {
  const owners = owner ? [owner] : [];
  const fits = owner !== undefined && text.sizeOf({ startLine, endLine }) <= TARGET_CHARS;
  if (members.length === 0 || fits) return [{ startLine, endLine, owners }];

  const pieces: Piece[] = [];
  let line = startLine;
  for (const member of members) {
    if (line < member.startLine)
      pieces.push({ startLine: line, endLine: member.startLine - 1, owners });
    pieces.push(...splitByOwner(text, member, member.members, member));
    line = member.endLine + 1;
  }
  if (line <= endLine) pieces.push({ startLine: line, endLine, owners });
  return pieces;
}

/** Joins neighbors that are too small to say much on their own. */
function joinSmall(text: LineText, pieces: readonly Piece[]): Piece[] {
  const isSmall = (piece: Piece): boolean =>
    text.sizeOf(piece) < SMALL_CHARS &&
    piece.owners.every(({ symbol }) => SMALL_KINDS.has(symbol.kind));

  const groups: Piece[] = [];
  let canGrow = false;
  for (const piece of pieces) {
    const last = groups.at(-1);
    const joined = last && { startLine: last.startLine, endLine: piece.endLine };
    if (canGrow && last && joined && isSmall(piece) && text.sizeOf(joined) <= TARGET_CHARS) {
      groups[groups.length - 1] = { ...joined, owners: [...last.owners, ...piece.owners] };
    } else {
      groups.push(piece);
      canGrow = isSmall(piece);
    }
  }
  return groups;
}

function toChunks(path: string, text: LineText, piece: Piece, isWholeFile: boolean): Chunk[] {
  const names = piece.owners.map(({ symbol }) =>
    symbol.parentName === null ? symbol.name : `${symbol.parentName}.${symbol.name}`,
  );
  const [owner, ...others] = piece.owners;
  const single = others.length === 0 ? owner : undefined;
  const title = names.length === 0 ? path : `${path} › ${cut(names.join(", "))}`;

  return [...windowsOf(text, piece)].map((window, index) => {
    // The first window starts with the declaration itself; the others need to be told about it.
    const context = index > 0 && single ? `${title}\n${cut(single.symbol.signature)}` : title;
    return {
      kind: single ? "symbol" : isWholeFile ? "file" : "block",
      name: single ? (names[0] ?? null) : null,
      declares: index === 0 ? names : [],
      symbolIndex: single?.index ?? null,
      context,
      text: window.text,
      startLine: window.startLine,
      endLine: window.endLine,
      contentHash: hash(context, window.text),
    };
  });
}

type Window = LineRange & { text: string };

/** Cuts a range into overlapping windows of whole lines; only a very long line is cut itself. */
function* windowsOf(text: LineText, { startLine, endLine }: LineRange): Generator<Window> {
  let line = startLine;
  while (line <= endLine) {
    if (text.sizeOf({ startLine: line, endLine: line }) > MAX_CHARS) {
      yield* cutLine(text.of({ startLine: line, endLine: line }), line);
      line++;
      continue;
    }

    let last = line;
    while (last < endLine && text.sizeOf({ startLine: line, endLine: last + 1 }) <= TARGET_CHARS)
      last++;
    // Rather a slightly larger window than a last one with a few lines.
    if (text.sizeOf({ startLine: line, endLine }) <= MAX_CHARS) last = endLine;

    const range = text.trim({ startLine: line, endLine: last });
    if (range.startLine <= range.endLine) yield { ...range, text: text.of(range) };
    if (last === endLine) return;

    let next = last + 1;
    while (next - 1 > line && text.sizeOf({ startLine: next - 1, endLine: last }) <= OVERLAP_CHARS)
      next--;
    // Without room for a new line the next window would only repeat this one.
    const hasRoom = text.sizeOf({ startLine: next, endLine: last + 1 }) <= TARGET_CHARS;
    line = hasRoom ? next : last + 1;
  }
}

function* cutLine(content: string, line: number): Generator<Window> {
  for (let start = 0; start < content.length;) {
    let end = Math.min(start + TARGET_CHARS, content.length);
    if (end < content.length && isInsidePair(content, end)) end--;
    yield { startLine: line, endLine: line, text: content.slice(start, end) };
    if (end === content.length) return;
    start = end - OVERLAP_CHARS;
    if (isInsidePair(content, start)) start--;
  }
}

/** Whether a cut here would split an emoji or another character of two UTF-16 units. */
function isInsidePair(content: string, at: number): boolean {
  return /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(content.slice(at - 1, at + 1));
}

interface LineText {
  lineCount: number;
  of(range: LineRange): string;
  /** Length of the text, line ends included. */
  sizeOf(range: LineRange): number;
  /** The range without blank lines at its ends; empty (start after end) if all are blank. */
  trim(range: LineRange): LineRange;
}

function createLineText(source: string): LineText {
  const lines = source
    .replace(/^\uFEFF/, "")
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  // As in `files.line_count`, a final line end does not start another line.
  if (lines.at(-1) === "") lines.pop();

  const ends = [0];
  for (const line of lines) ends.push((ends.at(-1) ?? 0) + line.length + 1);
  const isBlank = (line: number): boolean => (lines[line - 1] ?? "").trim() === "";

  return {
    lineCount: lines.length,
    of: ({ startLine, endLine }) => lines.slice(startLine - 1, endLine).join("\n"),
    sizeOf: ({ startLine, endLine }) => (ends[endLine] ?? 0) - (ends[startLine - 1] ?? 0) - 1,
    trim({ startLine, endLine }) {
      let start = startLine;
      let end = endLine;
      while (start <= end && isBlank(start)) start++;
      while (end >= start && isBlank(end)) end--;
      return { startLine: start, endLine: end };
    },
  };
}

function cut(text: string): string {
  return text.length <= MAX_CONTEXT_PART ? text : `${text.slice(0, MAX_CONTEXT_PART)}…`;
}

function hash(context: string, text: string): string {
  return createHash("sha256").update(`${CHUNK_FORMAT}\0${context}\0${text}`).digest("hex");
}
