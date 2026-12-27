import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { hasWindowsAlias } from "../ast/lookups.ts";
import { RepoPathSchema, type ChangedFile } from "../contracts.ts";
import { PathError, resolveInRepo, type LinkCache, type RepoRoot } from "../fs/paths.ts";
import { detectLanguage, isDeniedPath } from "../fs/policy.ts";
import { openGitSnapshot, type GitSnapshot } from "./snapshot.ts";

/** A larger file counts as changed without reading it. The index does not hold such files. */
const MAX_COMPARED_BYTES = 64 * 1024 * 1024;
/** Files to compare before a signal can get through. */
const FILES_PER_TURN = 50;

/**
 * A name of a commit: a branch, a tag, a hash or `HEAD`, also with `~2` or `^` after it. It never starts
 * like an option. Ranges, `commit:path`, `@{…}` and `^{…}` are something else.
 */
const REVISION = /^(?!.*\.\.)[^\p{Cc}\s\-^~:?*[\]{}\\][^\p{Cc}\s:?*[\]{}\\]{0,999}$/u;
const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TREE_ENTRY = /^(\d{6}) \w+ ([0-9a-f]+)\t(.+)$/s;
const LINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

export interface Changes {
  /** The commit that the working tree was compared with. */
  base: string;
  /** Sorted by path. */
  changes: Pick<ChangedFile, "path" | "change">[];
}

export interface FindChangesOptions {
  root: RepoRoot;
  /** The name of a commit. What counts is the last one that it has in common with `HEAD`. */
  base: string;
  /** Files of the index. Those that git does not know are new, except in a submodule. */
  indexed: ReadonlySet<string>;
  /** Whether an import leads to this file, or did so. It can be one that is not source code. */
  isImported: (path: string) => boolean;
  signal: AbortSignal;
}

/**
 * Compares the files in the working tree with a commit, staged or not. git only says what is in the
 * commit, and the files are read here: for git, see `openGitSnapshot()`.
 *
 * Only source files and those that an indexed file imports are compared. A file with the line ends of Windows
 * has not changed if the commit has it with those of Unix, since git converts them like this.
 */
export async function findChanges({
  root,
  base,
  indexed,
  isImported,
  signal,
}: FindChangesOptions): Promise<Changes> {
  if (!REVISION.test(base)) throw new Error(`Not the name of a commit: ${JSON.stringify(base)}`);
  const snapshot = openGitSnapshot(root);
  let commit: string;
  let tree: Tree;
  let hidden: ReadonlySet<string>;
  try {
    commit = await findCommonCommit(snapshot, base, signal);
    tree = await readTree(snapshot, commit, signal);
    hidden = snapshot.isSparse ? await readHiddenPaths(snapshot, signal) : new Set();
  } finally {
    snapshot.close();
  }

  const links: LinkCache = new Map();
  const changes: Changes["changes"] = [];
  /** As they are called on the disk. Windows and macOS find them under another spelling, too. */
  const found = new Set<string>();
  let compared = 0;
  const takeTurns = async (): Promise<void> => {
    if (++compared % FILES_PER_TURN === 0) await nextTurn();
    signal.throwIfAborted();
  };
  for (const [path, { hash, isLink }] of tree.files) {
    const isRelevant = detectLanguage(path) !== undefined || isImported(path);
    if (!isRelevant || isDeniedPath(path)) continue;
    // oxlint-disable-next-line no-await-in-loop -- Gives a signal the chance to get through.
    await takeTurns();
    const file = findOnDisk(root, path, links);
    // The commit has both names, but such a disk has room for one of them. That is no change.
    if (file && file.path !== path && tree.files.has(file.path)) continue;
    if (!file) {
      // Links are not indexed. Windows can have them as files with the target as their content.
      if (!isLink && !hidden.has(path)) changes.push({ path, change: "deleted" });
      continue;
    }
    found.add(file.path);
    if (file.size > MAX_COMPARED_BYTES || !isBlob(readFileSync(file.absolutePath), hash)) {
      changes.push({ path: file.path, change: "modified" });
    }
  }
  for (const path of indexed) {
    if (tree.files.has(path) || found.has(path) || isInSubmodule(tree, path)) continue;
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await takeTurns();
    // The index can be older than the working tree.
    if (findOnDisk(root, path, links)) changes.push({ path, change: "added" });
  }
  changes.sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));
  return { base: commit, changes };
}

async function findCommonCommit(
  snapshot: GitSnapshot,
  base: string,
  signal: AbortSignal,
): Promise<string> {
  const readCommit = async (name: string): Promise<string> => {
    const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`];
    const { code, stdout, stderr } = await snapshot.run(args, signal);
    const hash = stdout.toString("latin1").trim();
    if (code === 0 && HASH.test(hash)) return hash;
    if (stderr !== "") throw new Error(`git cannot read ${name}: ${stderr}`);
    if (name === "HEAD") throw new Error("There is no commit yet to compare with");
    throw new Error(`There is no commit ${JSON.stringify(name)}`);
  };
  const head = await readCommit("HEAD");
  const other = await readCommit(base);
  const { code, stdout, stderr } = await snapshot.run(["merge-base", other, head], signal);
  const hash = stdout.toString("latin1").trim();
  if (code === 0 && HASH.test(hash)) return hash;
  const reason = stderr || "they have no commit in common, or the clone is too shallow to know it";
  throw new Error(`${base} cannot be compared with HEAD: ${reason}`);
}

interface Tree {
  /** The hash of the content of every file and link, by its path. */
  files: Map<string, { hash: string; isLink: boolean }>;
  /** The directories of submodules. Their files belong to other repositories. */
  submodules: Set<string>;
}

function isInSubmodule({ submodules }: Tree, path: string): boolean {
  if (submodules.size === 0) return false;
  let directory = posix.dirname(path);
  while (directory !== "." && !submodules.has(directory)) directory = posix.dirname(directory);
  return directory !== ".";
}

async function readTree(snapshot: GitSnapshot, commit: string, signal: AbortSignal): Promise<Tree> {
  const args = ["ls-tree", "-r", "-z", "--full-tree", commit, "--"];
  const tree: Tree = { files: new Map(), submodules: new Set() };
  for (const record of await readRecords(snapshot, args, signal)) {
    const [, mode, hash, path] = TREE_ENTRY.exec(record) ?? [];
    if (mode === undefined || hash === undefined || path === undefined) {
      throw new Error(`git listed a file in an unknown way: ${JSON.stringify(record)}`);
    }
    // The index does not have such names either: with a backslash, or with bytes that are no UTF-8.
    if (path.includes("\uFFFD") || !RepoPathSchema.safeParse(path).success) continue;
    if (mode === SUBMODULE_MODE) tree.submodules.add(path);
    else tree.files.set(path, { hash, isLink: mode === LINK_MODE });
  }
  return tree;
}

/** What `git sparse-checkout` leaves out of the working tree. It is noted in the index of git. */
async function readHiddenPaths(
  snapshot: GitSnapshot,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const records = await readRecords(snapshot, ["ls-files", "-z", "-t", "--cached", "--"], signal);
  return new Set(records.filter((entry) => entry.startsWith("S ")).map((entry) => entry.slice(2)));
}

async function readRecords(
  snapshot: GitSnapshot,
  args: readonly string[],
  signal: AbortSignal,
): Promise<string[]> {
  const { code, stdout, stderr } = await snapshot.run(args, signal);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`);
  return stdout.toString("utf8").split("\0").slice(0, -1);
}

/** The file at this path, not through a link. Its own path can differ in case, except on Linux. */
function findOnDisk(
  root: RepoRoot,
  path: string,
  links: LinkCache,
): { path: string; absolutePath: string; size: number } | undefined {
  if (hasWindowsAlias(path)) return undefined;
  let file;
  try {
    file = resolveInRepo(root, path, links);
  } catch (error) {
    const { code } = ((error as Error).cause ?? {}) as NodeJS.ErrnoException;
    const isLocked = code === "EACCES" || code === "EPERM" || code === "EBUSY";
    if (error instanceof PathError && !isLocked) return undefined;
    throw error;
  }
  const isSame =
    file.path === path ||
    (process.platform !== "linux" && file.path.toLowerCase() === path.toLowerCase());
  if (!isSame) return undefined;
  const stats = lstatSync(file.absolutePath, { throwIfNoEntry: false });
  return stats?.isFile() ? { ...file, size: stats.size } : undefined;
}

/** Whether git would store this content under this hash, as it is or with the line ends of Unix. */
function isBlob(content: Buffer, hash: string): boolean {
  const algorithm = hash.length === 64 ? "sha256" : "sha1";
  const isSame = (blob: Buffer): boolean =>
    createHash(algorithm).update(`blob ${blob.length}\0`).update(blob).digest("hex") === hash;
  if (isSame(content)) return true;
  if (!content.includes("\r\n")) return false;
  return isSame(Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1"));
}
