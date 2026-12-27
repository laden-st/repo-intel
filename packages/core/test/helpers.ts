import assert from "node:assert/strict";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { parseSync, rawTransferSupported } from "oxc-parser";

import { prepareIndexDirectory } from "../src/db/location.ts";
import {
  createCoreIndexer,
  locateIndex,
  openDatabase,
  openRepoRoot,
  ScanResultSchema,
  scanRepo,
  type Database,
  type Embedder,
  type FileIndexer,
  type RepoRoot,
  type ScanResult,
  type SourceFile,
  type VectorStatus,
} from "../src/index.ts";
import { toQueryTerms } from "../src/search/terms.ts";

export const FIXTURE = join(import.meta.dirname, "../../../fixtures/sample-ts-repo");

/** The program, for tests that run it as a process. */
export const CLI = join(import.meta.dirname, "../../cli/src/index.ts");

/** For `--import`: makes a process fail if it uses the network or loads the embedding library. */
export const GUARD = pathToFileURL(join(import.meta.dirname, "guard.ts")).href;

/** What it returns does not matter, unless it is a promise: the next one waits for that. */
type Cleanup = () => unknown;
const cleanups = new WeakMap<TestContext, Cleanup[]>();

/** Like `t.after()`, but last in, first out: a database closes before its directory is removed. */
export function onCleanup(t: TestContext, fn: Cleanup): void {
  const registered = cleanups.get(t);
  if (registered) {
    registered.push(fn);
    return;
  }
  const stack = [fn];
  cleanups.set(t, stack);
  t.after(async () => {
    // oxlint-disable-next-line no-await-in-loop -- The order is what this is for.
    for (const cleanup of stack.toReversed()) await cleanup();
  });
}

export function createTempDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "repo-intel-"));
  onCleanup(t, () => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  return directory;
}

/** A throwaway copy of the fixture, so that tests can edit files. */
export function copyFixture(t: TestContext): string {
  const repo = join(createTempDirectory(t), "repo");
  cpSync(FIXTURE, repo, { recursive: true });
  return repo;
}

export function writeRepoFile(repo: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

/**
 * A file that overflows the native stack of the parser on every platform. The lines are short: a
 * single long line would be taken for minified code and never reach the parser.
 */
export function writeCrashingFile(repo: string, path: string, depth = 100_000): void {
  const braces = "{".repeat(depth) + "}".repeat(depth);
  writeRepoFile(repo, path, `${braces.match(/.{1,100}/g)?.join("\n")}\n`);
}

/** A repository with only the given files. */
export function createRepo(t: TestContext, files: Record<string, string>): string {
  const repo = join(createTempDirectory(t), "repo");
  mkdirSync(repo);
  for (const [path, content] of Object.entries(files)) writeRepoFile(repo, path, content);
  return repo;
}

export interface Pipe {
  /** An absolute path like `//server/share`, but without a network. */
  path: string;
  /** Since the last call. */
  countVisits(): Promise<number>;
}

/** A named pipe of this machine, that notices whoever looks at it. Only for Windows. */
export function openPipe(t: TestContext, suffix = ""): Pipe {
  const name = `repo-intel-${process.pid}-${Date.now()}${suffix}`;
  const state = new Int32Array(new SharedArrayBuffer(8));
  // In a thread of its own, since whoever reads from the pipe waits for an answer.
  const worker = new Worker(
    `const { workerData: { path, state } } = require("node:worker_threads");
    require("node:net").createServer((visitor) => {
      Atomics.add(state, 1, 1);
      visitor.on("error", () => {}).destroy();
    }).listen(path, () => {
      Atomics.store(state, 0, 1);
      Atomics.notify(state, 0);
    });`,
    { eval: true, workerData: { path: `\\\\.\\pipe\\${name}`, state } },
  );
  onCleanup(t, () => void worker.terminate());
  assert.notEqual(Atomics.wait(state, 0, 0, 10_000), "timed-out");
  return {
    path: `//./pipe/${name}`,
    async countVisits() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Atomics.exchange(state, 1, 0);
    },
  };
}

/**
 * Creates links in a repository. A target is a path from its root, or it is taken as it is if it starts
 * with `..` or `//`; then a slash at its end says that it is a directory. Links from the root to
 * directories are junctions on Windows. Returns false if this user may not create the others.
 */
export function createLinks(repo: string, links: Record<string, string>): boolean {
  const directories = new Set<string>();
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    const isFinal = /^(?:\/\/|\.\.)/.test(target);
    const to = isFinal ? target : join(repo, target);
    // Not by looking at it, since a pipe counts that.
    const isDirectory = isFinal
      ? target.endsWith("/")
      : directories.has(target) || lstatSync(to, { throwIfNoEntry: false })?.isDirectory();
    if (isDirectory) directories.add(path);
    try {
      symlinkSync(to, join(repo, path), isDirectory ? (isFinal ? "dir" : "junction") : "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
      throw error;
    }
  }
  return true;
}

/** Creates or updates the index of a repository in its default place, and returns where that is. */
export function buildIndex(repo: string): string {
  const root = openRepoRoot(repo);
  const location = locateIndex(root, undefined);
  prepareIndexDirectory(location, true);
  const { db } = openDatabase(location);
  scanRepo({ db, root, indexer: createCoreIndexer(db, root) });
  db.close();
  return location;
}

export interface IndexedRepo {
  root: RepoRoot;
  db: Database;
  vectors: VectorStatus;
  indexer: FileIndexer;
  scan(): ScanResult;
}

/** Scans a repository with the real indexer into an in-memory database. */
export function indexRepo(
  t: TestContext,
  repo: string,
  { withVectors = false }: { withVectors?: boolean } = {},
): IndexedRepo {
  const { db, vectors } = openDatabase(":memory:", withVectors ? {} : { vectorExtension: false });
  onCleanup(t, () => db.close());
  const root = openRepoRoot(repo);
  const indexer = createCoreIndexer(db, root);
  const scan = () => ScanResultSchema.parse(scanRepo({ db, root, indexer }));
  scan();
  return { root, db, vectors, indexer, scan };
}

/** Words that the fake embedder treats as one, for matches that full-text search cannot find. */
const SYNONYMS = new Map([["erase", "delete"]]);

export interface FakeEmbedder extends Embedder {
  /** Every text it was given, in order. */
  inputs: string[];
}

/**
 * Counts words, so that texts with common words are close. Like the real one, it returns views of one
 * tensor per batch.
 */
export function createFakeEmbedder(model = "fake", dimensions = 384): FakeEmbedder {
  const inputs: string[] = [];
  return {
    model,
    dimensions,
    dtype: "q8",
    inputs,
    async embed(texts) {
      inputs.push(...texts);
      const tensor = new Float32Array(texts.length * dimensions);
      for (const [row, text] of texts.entries()) {
        for (const term of ["", ...toQueryTerms(text)]) {
          let hash = 7;
          for (const character of SYNONYMS.get(term) ?? term) {
            hash = (hash * 31 + (character.codePointAt(0) ?? 0)) % 1_000_003;
          }
          const index = row * dimensions + (hash % dimensions);
          tensor[index] = (tensor[index] ?? 0) + (term === "" ? 0.01 : 1);
        }
      }
      return texts.map((_, row) => tensor.subarray(row * dimensions, (row + 1) * dimensions));
    },
  };
}

/**
 * Moves the clock an hour ahead of the file system. A test cannot set the ctime of a file, and a
 * file that changed less than 2 s ago is always read again.
 */
export function letFilesSettle(t: TestContext): void {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_600_000 });
}

/** Moves mtimes into the past, as if the files had last been edited an hour ago. */
export function ageFiles(repo: string, paths: Iterable<string>): void {
  const anHourAgo = Date.now() / 1000 - 3600;
  for (const path of paths) utimesSync(join(repo, path), anHourAgo, anHourAgo);
}

export interface RecordingIndexer extends FileIndexer {
  version: string;
  /** Every file that went through the real parser, in order. */
  parsed: SourceFile[];
}

export function createRecordingIndexer(): RecordingIndexer {
  const parsed: SourceFile[] = [];
  return {
    version: "test-1",
    parsed,
    index(file) {
      parsed.push(file);
      const [error] = parseSync(file.path, file.source, {
        preserveParens: false,
        rawTransfer: rawTransferSupported(),
      }).errors;
      return error ? { parseError: error.message } : {};
    },
  };
}
