import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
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

/** Where a path leads that may go through links. */
export type FollowedPath =
  | {
      /** The same place, without a link on the way. */
      absolutePath: string;
      isDirectory: boolean;
      /** A link on the way has an absolute target, as every junction of Windows. */
      isRedirected: boolean;
      /** How many links there are on the way. */
      links: number;
    }
  | "missing"
  /** A link leads out of the repository. What is there was not looked at. */
  | "outside";

/** What `followLinks()` has found, by repository path. The file system must not change meanwhile. */
export type LinkCache = Map<string, FollowedPath>;

/** In one path, as in Linux. */
const MAX_LINKS = 40;

export function openRepoRoot(input: string): RepoRoot {
  const path = realPath(input, input);
  if (!statSync(path).isDirectory()) throw new PathError("INVALID", input);
  return { path, alias: resolve(input) };
}

/**
 * The only way to turn a path from outside (CLI, MCP, HTTP) into a file system path.
 * Accepts `/` and `\`, relative or absolute. Throws `PathError` unless the real target exists
 * inside the root and may be indexed. Nothing outside is touched to find that out. With `links`, what is
 * known about links is used again.
 */
export function resolveInRepo(root: RepoRoot, input: string, links?: LinkCache): ResolvedPath {
  const normalized = input.replaceAll("\\", "/");
  if (normalized === "" || normalized.includes("\0") || hasWindowsColon(normalized)) {
    throw new PathError("INVALID", input);
  }

  // Checked before touching the disk: a probe outside the root would reveal what exists there,
  // and a UNC path would open a network connection.
  const requested = resolve(root.path, normalized);
  const lexical = relativeInside(root.path, requested) ?? relativeInside(root.alias, requested);
  assertAllowed(lexical, input);

  // The same for every link on the way: only its text is read before its target is checked.
  const found = follow(root, lexical, input, links);
  if (found === "missing") throw new PathError("NOT_FOUND", input);
  if (found === "outside") throw new PathError("OUTSIDE_ROOT", input);

  // Checked again on the real path: the input may go through a link or a Windows alias.
  const absolutePath = realPath(found.absolutePath, input);
  const path = relativeInside(root.path, absolutePath);
  assertAllowed(path, input);
  return { path, absolutePath };
}

function follow(root: RepoRoot, path: string, input: string, links?: LinkCache): FollowedPath {
  try {
    return followLinks(root, path, links);
  } catch (error) {
    throw new PathError("INVALID", input, { cause: error });
  }
}

/**
 * Follows the links in a repository path (empty for the root) without opening one that leads outside: a
 * look at `//server/share/x` would already open a network connection. So each link is read, and its target
 * is checked before anything touches it. Throws if the file system does, and for a loop.
 *
 * A target counts as inside only if it is written with the path of the root or with its alias. Whether
 * another path leads to the same place cannot be known without going there.
 */
export function followLinks(
  root: RepoRoot,
  path: string,
  links?: LinkCache,
  budget = { links: MAX_LINKS },
): FollowedPath {
  if (path === "") {
    return { absolutePath: root.path, isDirectory: true, isRedirected: false, links: 0 };
  }
  const known = links?.get(path);
  if (known !== undefined) {
    // What is known counts too. Otherwise `l/l/l` would have no end if `l` leads to its own directory.
    if (typeof known !== "string") spend(budget, known.links, path);
    return known;
  }
  const before = budget.links;
  try {
    let found = followLast(root, path, links, budget);
    if (typeof found !== "string") found = { ...found, links: before - budget.links };
    links?.set(path, found);
    return found;
  } catch (error) {
    // Every link of a long chain would be followed again and again.
    links?.set(path, "outside");
    throw error;
  }
}

function spend(budget: { links: number }, links: number, path: string): void {
  budget.links -= links;
  if (budget.links < 0) throw new Error(`Too many links: ${path}`);
}

function followLast(
  root: RepoRoot,
  path: string,
  links: LinkCache | undefined,
  budget: { links: number },
): FollowedPath {
  const slash = path.lastIndexOf("/");
  const parent = followLinks(root, path.slice(0, Math.max(slash, 0)), links, budget);
  if (typeof parent === "string") return parent;
  if (!parent.isDirectory) return "missing";

  const absolutePath = join(parent.absolutePath, path.slice(slash + 1));
  const stats = lstatSync(absolutePath, { throwIfNoEntry: false });
  if (!stats) return "missing";
  if (!stats.isSymbolicLink()) return { ...parent, absolutePath, isDirectory: stats.isDirectory() };

  spend(budget, 1, path);
  const target = readlinkSync(absolutePath);
  // Where `a/../b` leads depends on the system if `a` is a link itself. No tool writes such a target.
  const isOnWindows = process.platform === "win32";
  if (climbsLate(target) || (isOnWindows && DEVICE_PATH.test(target))) return "outside";
  // Behind a junction, Windows starts a relative link from the junction, and not from where that leads.
  const isRelative = !isAbsolute(target);
  if (isOnWindows && isRelative && parent.isRedirected) return "outside";
  const requested = resolve(parent.absolutePath, target);
  const inside = relativeInside(root.path, requested) ?? relativeInside(root.alias, requested);
  if (inside === undefined || hasWindowsColon(inside)) return "outside";
  const found = followLinks(root, inside, links, budget);
  return typeof found === "string" || isRelative ? found : { ...found, isRedirected: true };
}

/** `\??\pipe\x`: a place that is not on a drive. For `resolve()` it is a directory `??` of the current one. */
const DEVICE_PATH = /^\\(?:\?\?|\\[?.])\\/;

/** Whether `..` comes after a name. */
function climbsLate(target: string): boolean {
  const segments = target.split(process.platform === "win32" ? /[\\/]/ : "/");
  const named = segments.findIndex((segment) => !["", ".", ".."].includes(segment));
  return named !== -1 && segments.includes("..", named);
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
