import { readdirSync } from "node:fs";
import { posix } from "node:path";

import {
  followLinks,
  relativeInside,
  type FollowedPath,
  type LinkCache,
  type RepoRoot,
} from "../fs/paths.ts";

/** Files that the resolver looks for in a directory, with any extension. */
const DIRECTORY_FILES = ["index", "package", "tsconfig"];
/** More than any real path has. */
const MAX_MARKS = 8;
/** `.js` can stand for `.ts`, and `moduleSuffixes` go in front of the extension. */
const EXTENSION = /(?:\.d)?\.[^.]*$/;
/** In the middle of a path as well: for `x/C:/y`, the resolver goes to the drive. */
const DRIVE_SEGMENT = /(?:^|[\\/])[A-Za-z]:/;
/**
 * Names that the resolver opens as something else, but Node.js does not: Windows drops dots and spaces at
 * the end, and `CON.json` is the console.
 */
const WINDOWS_ALIAS =
  /[. ](?:\/|$)|(?:^|\/)(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]|conin\$|conout\$)[. ]*(?:[.:/]|$)/i;

/** Whether Windows takes a name in this path for another one, or for a device. */
export function hasWindowsAlias(path: string): boolean {
  return process.platform === "win32" && WINDOWS_ALIAS.test(path);
}

/** Answers before the resolver runs, because it opens a path before anyone can reject it. */
export interface Lookups {
  /**
   * Whether the resolver may look for this path. It then opens more than that: the same name with
   * other extensions, the files of a directory, and the closest `package.json`. It may also take what
   * follows `?` or `#` for a suffix. None of it may be a link that leads outside.
   */
  isSafe(absolutePath: string): boolean;
  /** Like `followLinks()`, for an absolute path that may be outside itself. */
  follow(absolutePath: string): FollowedPath;
}

/** It keeps what it has seen: create a new one for every scan. */
export function createLookups(root: RepoRoot, links: LinkCache): Lookups {
  const verdicts = new Map<string, boolean>();
  const leaks = new Map<string, readonly string[] | null>();
  const manifests = new Map<string, boolean>();

  function follow(path: string): FollowedPath {
    try {
      return followLinks(root, path, links);
    } catch {
      // A loop, or no permission: nobody can say where it leads.
      return "outside";
    }
  }

  function inspect(path: string): boolean {
    if (path !== "") {
      const { dir, base } = posix.parse(path);
      if (!isSafeIn(dir, [base.replace(EXTENSION, "")])) return false;
    }
    const found = follow(path);
    if (found === "outside") return false;
    return found === "missing" || !found.isDirectory || isSafeIn(path, DIRECTORY_FILES);
  }

  /** Whether the resolver can look in a directory for files whose names start like these. */
  function isSafeIn(directory: string, starts: readonly string[]): boolean {
    const found = follow(directory);
    if (found === "outside") return false;
    // It does not get any further.
    if (found === "missing" || !found.isDirectory) return true;
    if (!hasSafeManifests(directory)) return false;
    const names = listLeaks(directory, found);
    return names !== null && !names.some((name) => starts.some((start) => canOpen(name, start)));
  }

  /** The resolver reads the closest `package.json`, going up along the path as it is written. */
  function hasSafeManifests(directory: string): boolean {
    let verdict = manifests.get(directory);
    if (verdict === undefined) {
      const isLeak = follow(posix.join(directory, "package.json")) === "outside";
      verdict = !isLeak && (directory === "" || hasSafeManifests(parentOf(directory)));
      manifests.set(directory, verdict);
    }
    return verdict;
  }

  /**
   * The links in a directory that lead outside from there. Null if it cannot be listed. They depend on
   * the way to the directory in one point only, see `isRedirected`. A directory can have a link to itself,
   * and then there is no end of ways.
   */
  function listLeaks(
    directory: string,
    { absolutePath, isRedirected }: Exclude<FollowedPath, string>,
  ): readonly string[] | null {
    const key = `${isRedirected}:${absolutePath}`;
    let names = leaks.get(key);
    if (names === undefined) {
      try {
        names = readdirSync(absolutePath, { withFileTypes: true })
          .filter((entry) => entry.isSymbolicLink())
          .map(({ name }) => name)
          .filter((name) => follow(posix.join(directory, name)) === "outside");
      } catch {
        names = null;
      }
      leaks.set(key, names);
    }
    return names;
  }

  return {
    isSafe(absolutePath) {
      const path = relativeInside(root.path, absolutePath);
      if (path === undefined) return false;
      let verdict = verdicts.get(path);
      if (verdict === undefined) {
        const paths = listReadings(path);
        verdict = paths !== null && paths.every((each) => !isForeign(each) && inspect(each));
        verdicts.set(path, verdict);
      }
      return verdict;
    },
    follow(absolutePath) {
      const path = relativeInside(root.path, absolutePath);
      return path === undefined || isForeign(path) ? "outside" : follow(path);
    },
  };
}

function parentOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

/** The path, and what is left of it in front of each `?` and `#`. Null if there are too many. */
function listReadings(path: string): string[] | null {
  const marks = [...path.matchAll(/[?#]/g)];
  if (marks.length > MAX_MARKS) return null;
  // In `Issue #1` the space belongs to the name. At the end of a name, Windows drops it.
  return [path, ...marks.map(({ index }) => path.slice(0, index).replace(/(?<=[^. /])[. ]+$/, ""))];
}

/** On other systems, `C:` is an ordinary name. */
export function hasDrive(path: string): boolean {
  return process.platform === "win32" && DRIVE_SEGMENT.test(path);
}

/** Whether Windows takes a path for something else than a file with this name. */
function isForeign(path: string): boolean {
  return hasDrive(path) || hasWindowsAlias(path);
}

/**
 * Whether a file system may open this link for `start` with any extension. In doubt it does: Windows
 * has short names (`LINKED~1`) and streams (`link::$DATA`), and beyond ASCII every system has rules of its
 * own for equal names.
 */
function canOpen(link: string, start: string): boolean {
  if (/[~:]|[^ -~]/.test(start) || /[^ -~]/.test(link)) return true;
  const [name, wanted] = [link.toLowerCase(), start.toLowerCase()];
  return name === wanted || name.startsWith(`${wanted}.`);
}
