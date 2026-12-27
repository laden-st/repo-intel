import { extname } from "node:path";

import type { Language, SkipReason } from "../contracts.ts";

/** Files above this size are not read. Hand-written source is never this large. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** A `.gitignore` above this size is treated as unreadable. */
export const MAX_GITIGNORE_BYTES = 1024 * 1024;

/** Changes in a resolver configuration above this size are recognized by its stat data only. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/** For `repo-intel.json`. Every path in the repository is compared with every pattern in it. */
export const MAX_PROJECT_CONFIG_BYTES = 64 * 1024;
export const MAX_PROJECT_CONFIG_PATTERNS = 1000;

const RESOLVER_CONFIG = /(?:^|\/)(?:[jt]sconfig[^/]*|package)\.json$/;

const BINARY_SNIFF_BYTES = 8000;
const MINIFIED_AVERAGE_LINE_LENGTH = 300;

const DENIED_NAMES = new Set([
  "node_modules",
  "dist",
  ".git",
  // The default place of the index itself.
  ".repo-intel",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".pypirc",
  ".git-credentials",
]);

const DENIED_PATTERNS = [
  /^\.env/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/,
  /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|asc|gpg)$/,
];

const KEY_START = "-----BEGIN ";
/** The rest of the header. All expressions for keys are sticky: they match at one position or not at all. */
const KEY_LABEL = /(?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/y;
/**
 * What can stand between the header and the key: the syntax of strings in source code, or an armor header
 * of encrypted PEM and of PGP keys. Its length is capped to bound the work at each position.
 */
const KEY_FILLER =
  /\\[rn]|["'`+,\s]|(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID): [^\\\r\n"'`]{0,200}(?=[\\\r\n"'`])/y;
const KEY_MATERIAL = /[A-Za-z0-9+/]{32}/y;

const DECLARATION_FILE = /\.d\.[cm]?ts$/;

const LANGUAGES = new Map<string, Language>([
  [".ts", "typescript"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".tsx", "tsx"],
  [".js", "javascript"],
  [".mjs", "javascript"],
  [".cjs", "javascript"],
  [".jsx", "jsx"],
]);

/** Whether a file or directory with this name must never be read. No setting can override it. */
export function isDeniedName(name: string): boolean {
  const canonical = trimWindowsSuffix(name.toLowerCase());
  return DENIED_NAMES.has(canonical) || DENIED_PATTERNS.some((pattern) => pattern.test(canonical));
}

/** Windows ignores dots and spaces at the end of a name: `dist.` opens `dist`. */
function trimWindowsSuffix(name: string): string {
  if (process.platform !== "win32") return name;
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end--;
  return name.slice(0, end);
}

export function isDeniedPath(repoPath: string): boolean {
  return repoPath.split("/").some(isDeniedName);
}

/** Whether the content of this file decides how imports resolve. */
export function isResolverConfig(repoPath: string): boolean {
  return RESOLVER_CONFIG.test(repoPath.toLowerCase());
}

/** The language of a file worth indexing. Declaration files describe code that lives elsewhere. */
export function detectLanguage(name: string): Language | undefined {
  const lowerCased = name.toLowerCase();
  if (DECLARATION_FILE.test(lowerCased)) return undefined;
  return LANGUAGES.get(extname(lowerCased));
}

export type InspectedContent =
  | { source: string; lineCount: number; skipReason?: never }
  | { skipReason: SkipReason };

/** Decodes a file, unless its content must not be indexed. */
export function inspectContent(content: Buffer): InspectedContent {
  if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { skipReason: "binary" };

  const source = content.toString("utf8");
  if (hasPrivateKey(source)) return { skipReason: "private-key" };

  const lineCount = countLines(source);
  if (source.length / Math.max(lineCount, 1) > MINIFIED_AVERAGE_LINE_LENGTH) {
    return { skipReason: "minified" };
  }
  return { source, lineCount };
}

/**
 * Whether a key header is followed by key material; a bare header in a parser or a comment does not count.
 *
 * An armor header can contain a key header, so the text after one can be reached from thousands of others.
 * Each position is therefore visited once. As a single expression, this took minutes for a hostile file.
 */
function hasPrivateKey(source: string): boolean {
  let visited: Uint8Array | undefined;
  let start = source.indexOf(KEY_START);
  for (; start !== -1; start = source.indexOf(KEY_START, start + 1)) {
    let at = findEnd(KEY_LABEL, source, start + KEY_START.length);
    if (at === undefined) continue;
    visited ??= new Uint8Array(source.length + 1);
    while (at !== undefined && visited[at] === 0) {
      visited[at] = 1;
      // First, because key material can start with a plus, which is string syntax as well.
      if (findEnd(KEY_MATERIAL, source, at) !== undefined) return true;
      at = findEnd(KEY_FILLER, source, at);
    }
  }
  return false;
}

/** Where the match of a sticky expression ends that starts at this position. */
function findEnd(sticky: RegExp, source: string, at: number): number | undefined {
  sticky.lastIndex = at;
  return sticky.test(source) ? sticky.lastIndex : undefined;
}

function countLines(source: string): number {
  if (source === "") return 0;
  let newlines = 0;
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) newlines++;
  return source.endsWith("\n") ? newlines : newlines + 1;
}
