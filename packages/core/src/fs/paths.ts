import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { PathErrorCode } from "../contracts.ts";
import { isDeniedPath } from "./policy.ts";

const MESSAGES: Record<PathErrorCode, string> = {
  INVALID: "Invalid path",
  OUTSIDE_ROOT: "Path is outside the repository",
  DENIED: "Path is never indexed or returned",
  NOT_FOUND: "Path does not exist",
  NOT_INDEXED: "Path is not in the index",
};

export class PathError extends Error {
  override readonly name = "PathError";
  readonly code: PathErrorCode;

  constructor(code: PathErrorCode, input: string, options?: ErrorOptions) {
    super(`${MESSAGES[code]}: ${JSON.stringify(input)}`, options);
    this.code = code;
  }
}

export interface RepoRoot {
  /** Real absolute path, with symlinks and Windows short names resolved. */
  readonly path: string;
  /** Absolute path as the user wrote it, so that inputs built from it are accepted too. */
  readonly alias: string;
}

export interface ResolvedPath {
  /** Relative to the root, with `/` separators: the form stored in the index. */
  path: string;
  absolutePath: string;
}

export function openRepoRoot(input: string): RepoRoot {
  const path = realPath(input, input);
  if (!statSync(path).isDirectory()) throw new PathError("INVALID", input);
  return { path, alias: resolve(input) };
}

/**
 * The only way to turn a path from outside (CLI, MCP, HTTP) into a file system path.
 * Accepts `/` and `\`, relative or absolute. Throws `PathError` unless the real target exists
 * inside the root and may be indexed.
 */
export function resolveInRepo(root: RepoRoot, input: string): ResolvedPath {
  const normalized = input.replaceAll("\\", "/");
  if (normalized === "" || normalized.includes("\0") || hasWindowsColon(normalized)) {
    throw new PathError("INVALID", input);
  }

  // Checked before touching the disk: a probe outside the root would reveal what exists there,
  // and a UNC path would open a network connection.
  const requested = resolve(root.path, normalized);
  const lexical = relativeInside(root.path, requested) ?? relativeInside(root.alias, requested);
  assertAllowed(lexical, input);

  // Checked again on the real path: the input may go through a symlink or a Windows alias.
  const absolutePath = realPath(join(root.path, lexical), input);
  const path = relativeInside(root.path, absolutePath);
  assertAllowed(path, input);
  return { path, absolutePath };
}

function assertAllowed(path: string | undefined, input: string): asserts path is string {
  if (path === undefined) throw new PathError("OUTSIDE_ROOT", input);
  if (path === "") throw new PathError("INVALID", input);
  if (isDeniedPath(path)) throw new PathError("DENIED", input);
}

/** `target` relative to `parent` with `/` separators, or undefined when it is not inside. */
export function relativeInside(parent: string, target: string): string | undefined {
  const path = relative(parent, target);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined;
  return path.replaceAll(sep, "/");
}

/**
 * On Windows a colon is only valid after a leading drive letter. Anywhere else it names an NTFS
 * stream (`.env::$DATA` reads `.env`) or a drive-relative path (`C:file.ts`).
 */
function hasWindowsColon(normalized: string): boolean {
  return process.platform === "win32" && normalized.replace(/^[A-Za-z]:\//, "").includes(":");
}

function realPath(path: string, input: string): string {
  try {
    // The native version also expands Windows short names (`ENV~1`) and restores the real case.
    return realpathSync.native(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const notFound = code === "ENOENT" || code === "ENOTDIR";
    throw new PathError(notFound ? "NOT_FOUND" : "INVALID", input, { cause: error });
  }
}
