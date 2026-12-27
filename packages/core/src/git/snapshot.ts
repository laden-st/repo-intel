import { execFile } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

import { relativeInside, type RepoRoot } from "../fs/paths.ts";
import { findGit } from "./program.ts";

/** For what is copied: names of branches and tags, and what they point to. */
const MAX_COPIED_FILES = 20_000;
const MAX_COPIED_BYTES = 64 * 1024 * 1024;
/** For the files with a path in them, and for the configuration. */
const MAX_POINTER_BYTES = 64 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;

/** For one answer of git. The list of a million files takes about 100 MB. */
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

/** Names of branches and tags, in both formats that git has for them, and the borders of a shallow clone. */
const REFS = ["HEAD", "packed-refs", "refs", "reftable", "shallow"];

export interface GitAnswer {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface GitSnapshot {
  /** Whether a part of the files is left out of the working tree on purpose. */
  isSparse: boolean;
  /** Rejects if git could not be run, was killed or took too long. Any exit code is an answer. */
  run(args: readonly string[], signal: AbortSignal): Promise<GitAnswer>;
  close(): void;
}

/**
 * Lets git read the commits of a repository that is not trusted. Many settings make git start a program
 * (`core.fsmonitor`, `diff.external`, `filter.<any name>.clean`, …) or open a file anywhere (`include.path`,
 * also on another computer), and there is no switch that turns them all off. So git never gets to see the
 * settings: it works in a new directory with a copy of the branches and tags and a configuration of ours.
 * Of the repository itself it only opens the directory of the objects, which holds no settings.
 *
 * For the same reason git never looks at the working tree or its `.gitattributes`.
 */
export function openGitSnapshot(root: RepoRoot): GitSnapshot {
  const program = findGit(root);
  const { own, common } = locateGitDirectory(root);
  const objects = join(common, "objects");
  // Git would follow links in it. Reading the list to its end is what refuses them.
  for (const _ of listFiles(objects));
  // Not looked up in the list: Windows and macOS find it under other spellings as well.
  if (getOrdinary(join(objects, "info", "alternates"))) {
    throw new Error("This git repository borrows objects from another one, which is not supported");
  }

  const directory = mkdtempSync(join(tmpdir(), "repo-intel-git-"));
  const close = (): void =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    const budget = { files: MAX_COPIED_FILES, bytes: MAX_COPIED_BYTES };
    const target = join(directory, "git");
    mkdirSync(join(target, "refs"), { recursive: true });
    for (const name of REFS) copy(join(common, name), join(target, name), budget);
    let gitDirectory = target;
    if (own !== common) {
      // A linked working tree has a `HEAD` of its own. This is how git keeps it.
      gitDirectory = join(target, "worktrees", "linked");
      mkdirSync(gitDirectory, { recursive: true });
      writeFileSync(join(gitDirectory, "commondir"), "../..\n");
      for (const name of ["HEAD", "refs", "reftable"]) {
        copy(join(own, name), join(gitDirectory, name), budget);
      }
    }
    for (const place of new Set([target, gitDirectory])) assertOwnTables(join(place, "reftable"));
    const isSparse = getOrdinary(join(own, "info", "sparse-checkout")) !== undefined;
    if (isSparse) {
      for (const name of readdirSync(own)) {
        if (/^(?:index|sharedindex\.[0-9a-f]+)$/.test(name)) {
          copy(join(own, name), join(gitDirectory, name), budget);
        }
      }
    }
    writeFileSync(join(target, "config"), describeFormat(common));
    const empty = join(directory, "empty");
    writeFileSync(empty, "");
    const env = createEnvironment(gitDirectory, objects, empty);
    const switches = createSwitches(empty);
    return {
      isSparse,
      run: (args, signal) => run(program, [...switches, ...args], { cwd: directory, env, signal }),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * Everything that could lead a command to a program, to the network or to another place, once more by name.
 * With the configuration above nothing of it is set. This is for a later version of git, or of this file.
 */
function createSwitches(empty: string): string[] {
  const settings = {
    "core.fsmonitor": "false",
    "core.hooksPath": join(empty, "none"),
    "core.attributesFile": empty,
    "core.excludesFile": empty,
    "core.pager": "",
    "core.sshCommand": "false",
    "protocol.allow": "never",
    "gc.auto": "0",
    "maintenance.auto": "false",
    // This file can name packs in other directories.
    "core.multiPackIndex": "false",
  };
  const values = Object.entries(settings).flatMap(([name, value]) => ["-c", `${name}=${value}`]);
  return ["--no-pager", "--no-replace-objects", ...values];
}

/** Of the environment, nothing that is for git remains, such as what git itself sets for a hook. */
function createEnvironment(
  gitDirectory: string,
  objects: string,
  empty: string,
): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  return {
    ...Object.fromEntries(inherited),
    GIT_DIR: gitDirectory,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: empty,
    GIT_CONFIG_GLOBAL: empty,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "none",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  };
}

function run(
  program: string,
  args: readonly string[],
  { cwd, env, signal }: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
): Promise<GitAnswer> {
  return new Promise((resolvePromise, reject) => {
    let settle: (() => void) | undefined;
    const child = execFile(
      program,
      args,
      {
        cwd,
        env,
        signal,
        encoding: "buffer",
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout, stderrBytes) => {
        const stderr = stderrBytes.toString("utf8").trim();
        settle = () => {
          if (!error) resolvePromise({ code: 0, stdout, stderr });
          else if (typeof error.code === "number") {
            resolvePromise({ code: error.code, stdout, stderr });
          } else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(new Error("The commit has too many files to compare them"));
          } else if (error.killed && !signal.aborted) {
            reject(new Error(`git did not answer within ${TIMEOUT_MS / 1000} s`));
          } else reject(error);
        };
        // It was never started, so it does not end either.
        if (child.pid === undefined) settle();
      },
    );
    // After the callback, and also after an abort: until then, git still uses its directory.
    child.once("close", () => settle?.());
  });
}

interface GitDirectory {
  /** What belongs to this working tree, such as `HEAD`. */
  own: string;
  /** What all working trees of the repository share. The same, if there is only one. */
  common: string;
}

/**
 * Finds the directory of git without looking further than necessary. `.git` can be a file that names any
 * place, also one on another computer. It is followed only to a place on this one that names it in turn, as
 * git does it for linked working trees.
 */
function locateGitDirectory(root: RepoRoot): GitDirectory {
  const path = join(root.path, ".git");
  const stats = getOrdinary(path);
  if (!stats) {
    throw new Error(`${root.path} is not the top directory of a git working tree`);
  }
  if (stats.isDirectory()) return { own: path, common: path };

  const refuse = (why: string): Error =>
    new Error(
      `${path} leads to another directory, but ${why}. Only linked working trees can do that`,
    );
  const target = /^gitdir: (.+?)\r?\n?$/.exec(readPointer(path))?.[1];
  if (target === undefined) throw refuse("does not name one");
  const own = resolve(root.path, target);
  if (process.platform === "win32" && !/^[A-Za-z]:\\/.test(own)) throw refuse("not on a drive");
  if (isInRepo(root, own)) throw refuse("to one of its own");
  const worktrees = dirname(own);
  if (basename(worktrees) !== "worktrees") throw refuse("not to one for a linked working tree");
  if (hasLink(own)) throw refuse("through a link");
  const pointer = join(own, "gitdir");
  if (!getOrdinary(pointer)?.isFile()) throw refuse("nothing there leads back");
  const back = resolve(own, readPointer(pointer).trim());
  const isBack = [root.path, root.alias].some((parent) => relativeInside(parent, back) === ".git");
  if (!isBack) throw refuse("that belongs to another working tree");
  return { own, common: dirname(worktrees) };
}

function isInRepo(root: RepoRoot, path: string): boolean {
  return [root.path, root.alias].some((parent) => relativeInside(parent, path) !== undefined);
}

/** Whether there is a link on the way to this path, looking at each part before the next one. */
function hasLink(path: string): boolean {
  let place = parse(path).root;
  for (const name of path.slice(place.length).split(sep)) {
    place = join(place, name);
    if (lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  }
  return false;
}

function readPointer(path: string): string {
  const { size } = lstatSync(path);
  if (size > MAX_POINTER_BYTES) throw new Error(`${path} is too large: ${size} bytes`);
  return readFileSync(path, "utf8");
}

/** What is at a path if it is a file or a directory; undefined if there is nothing. Fails for a link. */
function getOrdinary(path: string) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats && !stats.isFile() && !stats.isDirectory()) {
    throw new Error(`${path} is neither a file nor a directory. git is not allowed to follow it`);
  }
  return stats;
}

/** Every file below a directory, with `/` in its path. Fails for anything that is no file or directory. */
function* listFiles(directory: string, inner = ""): Generator<string> {
  if (inner === "" && !getOrdinary(directory)?.isDirectory()) {
    throw new Error(`${directory} is not a directory`);
  }
  for (const entry of readdirSync(join(directory, inner), { withFileTypes: true })) {
    const path = inner === "" ? entry.name : `${inner}/${entry.name}`;
    const isKnown = entry.isFile() || entry.isDirectory();
    const found = isKnown ? entry : getOrdinary(join(directory, path));
    if (found?.isDirectory()) yield* listFiles(directory, path);
    else if (found) yield path;
  }
}

/** Copies a file, or a directory with its files, if it exists. */
function copy(from: string, to: string, budget: { files: number; bytes: number }): void {
  const stats = getOrdinary(from);
  if (!stats) return;
  for (const path of stats.isDirectory() ? listFiles(from) : [""]) {
    const source = join(from, path);
    budget.files--;
    budget.bytes -= lstatSync(source).size;
    if (budget.files < 0 || budget.bytes < 0) {
      throw new Error("This git repository has too many branches and tags");
    }
    const target = join(to, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

/** `0x000000000001-0x000000000002-5fb3c1a2.ref`: the range of its updates, and a random number. */
const TABLE = /^(?:0x)?[0-9a-f]+-(?:0x)?[0-9a-f]+-[0-9a-f]+\.(?:ref|log)$/i;

/** The newer format for branches and tags has a list of its files, which git opens wherever they are. */
function assertOwnTables(directory: string): void {
  const list = join(directory, "tables.list");
  if (!getOrdinary(list)) return;
  for (const name of readFileSync(list, "utf8").split("\n")) {
    if (name !== "" && !TABLE.test(name)) {
      throw new Error(
        `The list of reftables names something else: ${JSON.stringify(name.slice(0, 100))}`,
      );
    }
  }
}

/** The two properties of a repository that git has to know to read it. */
function describeFormat(common: string): string {
  const lines = ["[core]", "repositoryFormatVersion = 1", "bare = true", "[extensions]"];
  if (getOrdinary(join(common, "reftable"))) lines.push("refStorage = reftable");
  const config = join(common, "config");
  const stats = getOrdinary(config);
  if (stats?.isFile() && stats.size <= MAX_CONFIG_BYTES) {
    // One line at a time, without its spaces: the file can be a megabyte of them.
    const isSha256 = readFileSync(config, "utf8")
      .split("\n")
      .some((line) =>
        /^(?:\[extensions\])?objectformat=sha256(?:[#;]|$)/i.test(line.replaceAll(/[\s"]+/g, "")),
      );
    if (isSha256) lines.push("objectFormat = sha256");
  }
  return `${lines.join("\n")}\n`;
}
