import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import ignore from "ignore";
import * as z from "zod";

import { PathError, resolveInRepo, type RepoRoot } from "./paths.ts";
import { MAX_PROJECT_CONFIG_BYTES, MAX_PROJECT_CONFIG_PATTERNS } from "./policy.ts";

/** Optional settings of a repository, read only at its root. */
export const PROJECT_CONFIG = "repo-intel.json";

const FORBIDDEN_CHARACTER = /[\p{Cc}\\]/u;
const DOT_SEGMENT = /(?:^|\/)\.\.?(?:\/|$)/;

/** What the syntax of `.gitignore` would pass over in silence is a mistake here. */
const PatternSchema = z
  .string()
  .refine((pattern) => pattern.trim() !== "", "is empty")
  .refine((pattern) => !pattern.startsWith("!"), 'starts with "!", but can only leave out files')
  .refine((pattern) => !pattern.startsWith("#"), 'starts with "#", which would be a comment')
  .refine((pattern) => !FORBIDDEN_CHARACTER.test(pattern), 'has a "\\". Separate names with "/"')
  .refine((pattern) => !DOT_SEGMENT.test(pattern), 'has "." or ".." as a name and never matches');

/** Strict, so that nobody takes a setting for one that has an effect. */
const ProjectConfigSchema = z.strictObject({
  /** Files and directories that are not indexed, in the syntax of `.gitignore`. */
  exclude: z.array(PatternSchema).max(MAX_PROJECT_CONFIG_PATTERNS).default([]),
});

/** Whether a file, or a directory with all that is in it, is left out. Takes repository paths. */
export type Exclusion = (path: string, isDirectory: boolean) => boolean;

/**
 * Reads what a repository wants to be left out of its index. The file can come from anyone, so this is all
 * that it can say. It is asked in addition to the deny list and to `.gitignore`, and never instead of them.
 *
 * Throws if there is such a file but it cannot be used: the index would hold more than was asked for.
 */
export function readExclusion(root: RepoRoot): Exclusion {
  const text = readProjectConfig(root);
  if (text === undefined) return () => false;
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (error) {
    throw new Error(`${PROJECT_CONFIG} is not valid JSON`, { cause: error });
  }
  const { success, data, error } = ProjectConfigSchema.safeParse(input);
  if (!success) {
    const issues = error.issues.map(({ path, message }) => [...path, message].join(" "));
    throw new Error(`${PROJECT_CONFIG}: ${issues.join("; ")}`);
  }
  // Like the matchers for `.gitignore`: without case where file systems compare without it.
  const matcher = ignore({ ignorecase: process.platform !== "linux" }).add(data.exclude);
  return (path, isDirectory) => matcher.ignores(isDirectory ? `${path}/` : path);
}

/** Undefined if there is none. */
function readProjectConfig(root: RepoRoot): string | undefined {
  // A link that leads nowhere is there, although `resolveInRepo()` finds nothing.
  if (!lstatSync(join(root.path, PROJECT_CONFIG), { throwIfNoEntry: false })) return undefined;
  let absolutePath: string;
  try {
    ({ absolutePath } = resolveInRepo(root, PROJECT_CONFIG));
  } catch (error) {
    if (!(error instanceof PathError)) throw error;
    throw new Error(`${PROJECT_CONFIG} is a link that is not followed`, { cause: error });
  }
  const stats = lstatSync(absolutePath);
  if (!stats.isFile()) throw new Error(`${PROJECT_CONFIG} is not a file`);
  if (stats.size > MAX_PROJECT_CONFIG_BYTES) {
    throw new Error(`${PROJECT_CONFIG} is too large: ${stats.size} bytes`);
  }
  return readFileSync(absolutePath, "utf8").replace(/^\uFEFF/, "");
}
