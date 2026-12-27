// Repositories made with the real git, for the tests of `diff`.
import { spawnSync } from "node:child_process";
import { devNull } from "node:os";
import type { TestContext } from "node:test";

import { createRepo } from "./helpers.ts";

/** Without the settings of whoever runs the tests, such as a signature for every commit. */
const ENVIRONMENT = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

export interface GitRepo {
  path: string;
  /** Runs git the ordinary way, with all that the repository says. Fails if git does. */
  git(...args: string[]): string;
  /** The same, for a command that may fail. */
  tryGit(...args: string[]): void;
  commitAll(message?: string): string;
}

export function openGitRepo(path: string): GitRepo {
  const run = (args: string[]) =>
    spawnSync("git", args, { cwd: path, env: ENVIRONMENT, encoding: "utf8", timeout: 20_000 });
  const git = (...args: string[]): string => {
    const { status, stdout, stderr, error } = run(args);
    if (status !== 0) throw new Error(`git ${args.join(" ")}: ${error?.message ?? stderr}`);
    return stdout.trim();
  };
  return {
    path,
    git,
    tryGit: (...args) => void run(args),
    commitAll(message = "work") {
      git("add", "--all");
      git("commit", "--quiet", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
  };
}

/** A repository with one commit on the branch `main` that has the given files. */
export function createGitRepo(
  t: TestContext,
  files: Record<string, string>,
  ...initOptions: string[]
): GitRepo {
  const repo = openGitRepo(createRepo(t, files));
  repo.git("init", "--quiet", "--initial-branch=main", ...initOptions);
  repo.commitAll("start");
  return repo;
}
