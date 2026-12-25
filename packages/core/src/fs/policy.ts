import { extname } from "node:path";

import type { Language, SkipReason } from "../contracts.ts";

/** Files above this size are not read. Hand-written source is never this large. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** A `.gitignore` above this size is treated as unreadable. */
export const MAX_GITIGNORE_BYTES = 1024 * 1024;

/** Changes in a resolver configuration above this size are recognized by its stat data only. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

const RESOLVER_CONFIG = /(?:^|\/)(?:tsconfig[^/]*|package)\.json$/;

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

const STRING_SYNTAX = /\\[rn]|["'`+,\s]/.source;

/** Precedes the key material in encrypted PEM and in PGP keys. */
const ARMOR_HEADER =
  /(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID): [^\\\r\n"'`]{0,200}(?=[\\\r\n"'`])/
    .source;

/**
 * A key header followed by key material; a bare header in a parser or a comment does not match.
 * Armor headers are capped in length to keep the match linear on hostile input.
 */
const EMBEDDED_PRIVATE_KEY = new RegExp(
  `-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:${STRING_SYNTAX}|${ARMOR_HEADER})*[A-Za-z0-9+/]{32}`,
);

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
  if (EMBEDDED_PRIVATE_KEY.test(source)) return { skipReason: "private-key" };

  const lineCount = countLines(source);
  if (source.length / Math.max(lineCount, 1) > MINIFIED_AVERAGE_LINE_LENGTH) {
    return { skipReason: "minified" };
  }
  return { source, lineCount };
}

function countLines(source: string): number {
  if (source === "") return 0;
  let newlines = 0;
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) newlines++;
  return source.endsWith("\n") ? newlines : newlines + 1;
}
