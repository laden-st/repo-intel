import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

import { relativeInside, type RepoRoot } from "../fs/paths.ts";

const NAME = process.platform === "win32" ? "git.exe" : "git";

/**
 * Finds git in `PATH`. This is not left to the system: Windows looks in the current directory first, and
 * that can be a repository with a `git.exe` of its own. So only absolute entries count, and nothing in the
 * repository does. Package managers put its `node_modules/.bin` into `PATH`.
 */
export function findGit(root: RepoRoot, path = process.env["PATH"] ?? ""): string {
  const isInside = (place: string): boolean =>
    [root.path, root.alias].some((parent) => relativeInside(parent, place) !== undefined);
  for (const entry of path.split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(directory) || isInside(directory)) continue;
    const program = join(directory, NAME);
    if (isExecutable(program) && !isInside(realpathSync.native(program))) return program;
  }
  throw new Error("git was not found in PATH");
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    // Missing, or not for this user. The search goes on, as in a shell.
    return false;
  }
}
