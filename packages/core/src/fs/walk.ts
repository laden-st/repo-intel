import { lstatSync, readdirSync, readFileSync, statSync, type Dirent, type Stats } from "node:fs";
import { join } from "node:path";

import ignore, { type Ignore } from "ignore";

import type { Language, SkippedPath, SkipReason } from "../contracts.ts";
import { PROJECT_CONFIG, readExclusion, type Exclusion } from "./config.ts";
import type { RepoRoot } from "./paths.ts";
import { detectLanguage, isDeniedName, MAX_GITIGNORE_BYTES } from "./policy.ts";

export interface FoundFile {
  kind: "file";
  path: string;
  absolutePath: string;
  language: Language;
  stats: Stats;
}

export type WalkEntry =
  | FoundFile
  | { kind: "unsupported"; path: string }
  /** `mayHoldFiles`: the path is, or could be, a directory whose files are not reported. */
  | { kind: "skipped"; skipped: SkippedPath; mayHoldFiles: boolean };

interface IgnoreRules {
  /** Repository path of the directory that holds the `.gitignore`; empty for the root. */
  directory: string;
  matcher: Ignore;
}

interface Walk {
  root: RepoRoot;
  /** What `repo-intel.json` leaves out. No `.gitignore` brings it back. */
  isExcluded: Exclusion;
}

/** Yields every source file in a stable order, and every path it refuses to enter or read. */
export function walkRepo(root: RepoRoot): Generator<WalkEntry> {
  return walkDirectory({ root, isExcluded: readExclusion(root) }, "", []);
}

function* walkDirectory(
  walk: Walk,
  directory: string,
  inheritedRules: readonly IgnoreRules[],
): Generator<WalkEntry> {
  const { root } = walk;
  let entries: Dirent[];
  let rules = inheritedRules;
  try {
    entries = readdirSync(join(root.path, directory), { withFileTypes: true });
    if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      const content = readGitignore(join(root.path, directory, ".gitignore"));
      // Git compares names without case on Windows and macOS, as their file systems do.
      const matcher = ignore({ ignorecase: process.platform !== "linux" }).add(content);
      rules = [...rules, { directory, matcher }];
    }
  } catch (error) {
    // Without its .gitignore a directory is skipped as a whole rather than indexed too broadly.
    if (directory === "") throw error;
    if (!isNotFound(error)) {
      yield { kind: "skipped", skipped: unreadable(directory, error), mayHoldFiles: true };
    }
    return;
  }

  entries.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
  for (const entry of entries) {
    const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
    yield* visit(walk, path, entry, rules);
  }
}

function* visit(
  walk: Walk,
  path: string,
  entry: Dirent,
  rules: readonly IgnoreRules[],
): Generator<WalkEntry> {
  const { root, isExcluded } = walk;
  const skip = (reason: SkipReason, detail?: string): WalkEntry => ({
    kind: "skipped",
    skipped: { path, reason, ...(detail !== undefined && { detail }) },
    mayHoldFiles: false,
  });

  if (isDeniedName(entry.name)) {
    yield skip("denied");
    return;
  }
  if (entry.name.includes("\\")) {
    yield skip("unsupported-name");
    return;
  }

  const language = detectLanguage(entry.name);
  if (entry.isFile() && language === undefined) {
    yield { kind: "unsupported", path };
    return;
  }

  const absolutePath = join(root.path, path);
  let stats: Stats;
  try {
    stats = lstatSync(absolutePath);
  } catch (error) {
    if (!isNotFound(error)) {
      yield { kind: "skipped", skipped: unreadable(path, error), mayHoldFiles: !entry.isFile() };
    }
    return;
  }

  if (stats.isSymbolicLink()) {
    yield skip("symlink");
  } else if (stats.isDirectory()) {
    if (isIgnored(rules, path, true)) yield skip("ignored");
    else if (isExcluded(path, true)) yield skip("ignored", PROJECT_CONFIG);
    else yield* walkDirectory(walk, path, rules);
  } else if (stats.isFile()) {
    if (language === undefined) yield { kind: "unsupported", path };
    else if (isIgnored(rules, path, false)) yield skip("ignored");
    else if (isExcluded(path, false)) yield skip("ignored", PROJECT_CONFIG);
    else yield { kind: "file", path, absolutePath, language, stats };
  }
}

function readGitignore(absolutePath: string): string {
  const { size } = statSync(absolutePath);
  if (size > MAX_GITIGNORE_BYTES) throw new Error(`.gitignore is too large: ${size} bytes`);
  return readFileSync(absolutePath, "utf8");
}

/** The deepest `.gitignore` with an opinion wins, as in git. */
function isIgnored(rules: readonly IgnoreRules[], path: string, isDirectory: boolean): boolean {
  for (const { directory, matcher } of rules.toReversed()) {
    const local = directory === "" ? path : path.slice(directory.length + 1);
    const verdict = matcher.test(isDirectory ? `${local}/` : local);
    if (verdict.ignored) return true;
    if (verdict.unignored) return false;
  }
  return false;
}

/** The path disappeared while the scan was running: the same as scanning a moment later. */
export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function unreadable(path: string, error: unknown): SkippedPath {
  const { code, message } = error as NodeJS.ErrnoException;
  return { path, reason: "unreadable", detail: code ?? message };
}
