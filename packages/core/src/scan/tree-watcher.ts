import { lstatSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { basename, join, sep } from "node:path";

import type { RepoRoot } from "../fs/paths.ts";
import { detectLanguage, isDeniedPath } from "../fs/policy.ts";

/** Systems that report the changes in a whole tree, without following the links in it. */
const IS_TREE_WATCHED = process.platform === "win32" || process.platform === "darwin";

/** How often to look whether the repository is still the same directory. Not every system reports that. */
const IDENTITY_CHECK_MS = 5000;

/** Files whose content matters, apart from source code. For all others it only matters that they exist. */
const CONFIGURATION = /(?:\.json|^\.gitignore|^pnpm-workspace\.yaml)$/i;

export interface TreeWatcher {
  /** Makes sure that everything is watched that exists now. Call it before looking at the repository. */
  refresh(): void;
  close(): void;
}

/** One directory, or on some systems also all that is in it. */
interface Watched {
  watcher: FSWatcher;
  /** Tells the directory from another one that was put in its place. */
  identity: string;
}

/**
 * Calls `onChange` for everything in a repository that can make a difference for its index: what comes or
 * goes, and the content of source code and configurations. Nothing denied or irrelevant counts.
 *
 * Where only single directories can be watched, this is done here and not by Node.js: it also watches what
 * links lead to, wherever that is, and misses it if a directory is replaced by another one.
 */
export function watchTree(
  root: RepoRoot,
  isIrrelevant: (path: string) => boolean,
  onChange: () => void,
): TreeWatcher {
  /** By repository path; empty for the root. */
  let watched = new Map<string, Watched>();
  const isLeftOut = (path: string): boolean => isDeniedPath(path) || isIrrelevant(path);

  function refresh(): void {
    const previous = watched;
    watched = new Map();
    try {
      visit("", previous);
    } finally {
      for (const { watcher } of previous.values()) watcher.close();
    }
  }

  /** Watches a directory, or goes on with what watches it already, and then those in it. */
  function visit(directory: string, previous: Map<string, Watched>): void {
    const isRoot = directory === "";
    const absolutePath = join(root.path, directory);
    try {
      const identity = identify(absolutePath);
      if (identity === undefined) {
        if (isRoot) throw new Error(`${absolutePath} is no directory any more`);
        // Since it was listed.
        return;
      }
      let known = previous.get(directory);
      if (known?.identity === identity) previous.delete(directory);
      else {
        const watcher = watch(absolutePath, { recursive: IS_TREE_WATCHED });
        known = { watcher, identity };
        watcher.on("change", (type, name) => {
          // This is also how Linux says that the directory itself is gone or was moved. Another one can have
          // taken its place, even with the same inode.
          const isSelf = !IS_TREE_WATCHED && type === "rename" && name === basename(absolutePath);
          if (isSelf) forget(directory, watcher);
          else report(directory, type, name);
        });
        // Windows says this when the directory itself is deleted.
        watcher.on("error", () => forget(directory, watcher));
      }
      watched.set(directory, known);
      // It could have been replaced by a link just before it was watched.
      if (identify(absolutePath) !== identity) forget(directory, known.watcher);
      if (IS_TREE_WATCHED || !watched.has(directory)) return;
      for (const entry of readdirSync(absolutePath, { withFileTypes: true })) {
        const path = isRoot ? entry.name : `${directory}/${entry.name}`;
        if (entry.isDirectory() && !isLeftOut(path)) visit(path, previous);
      }
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Gone already, or nobody may look into it: the scan leaves it out as well.
      const isLost =
        code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM";
      if (isRoot || !isLost) throw error;
    }
  }

  function forget(directory: string, watcher: FSWatcher): void {
    watcher.close();
    if (watched.get(directory)?.watcher === watcher) watched.delete(directory);
    onChange();
  }

  function report(directory: string, type: string, name: string | Buffer | null): void {
    // Too much has happened at once to say what.
    if (name === null) return onChange();
    const inner = String(name).replaceAll(sep, "/");
    const path = directory === "" ? inner : `${directory}/${inner}`;
    if (isLeftOut(path)) return;
    const hasContent = detectLanguage(path) !== undefined || CONFIGURATION.test(basename(path));
    if (type === "rename" || hasContent) onChange();
  }

  refresh();
  const timer = setInterval(() => {
    let identity: string | undefined;
    try {
      identity = identify(root.path);
    } catch {
      // Nobody may look at it any more, or its disk is gone. The next `refresh()` fails for the same reason.
    }
    if (identity !== watched.get("")?.identity || identity === undefined) onChange();
  }, IDENTITY_CHECK_MS);

  return {
    refresh,
    close() {
      clearInterval(timer);
      for (const { watcher } of watched.values()) watcher.close();
      watched.clear();
    },
  };
}

/** Undefined if there is no directory, but nothing, a file or a link. An inode can be used again at once. */
function identify(path: string): string | undefined {
  const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stats?.isDirectory() ? `${stats.dev}:${stats.ino}:${stats.birthtimeNs}` : undefined;
}
