import { cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { parseSync, rawTransferSupported } from "oxc-parser";

import {
  createCoreIndexer,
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

const cleanups = new WeakMap<TestContext, (() => void)[]>();

/** Like `t.after()`, but last in, first out: a database closes before its directory is removed. */
export function onCleanup(t: TestContext, fn: () => void): void {
  const registered = cleanups.get(t);
  if (registered) {
    registered.push(fn);
    return;
  }
  const stack = [fn];
  cleanups.set(t, stack);
  t.after(() => {
    for (const cleanup of stack.toReversed()) cleanup();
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

/** A repository with only the given files. */
export function createRepo(t: TestContext, files: Record<string, string>): string {
  const repo = join(createTempDirectory(t), "repo");
  mkdirSync(repo);
  for (const [path, content] of Object.entries(files)) writeRepoFile(repo, path, content);
  return repo;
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
