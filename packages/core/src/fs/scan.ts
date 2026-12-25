import { createHash, type Hash } from "node:crypto";
import { lstatSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";

import type { Language, ScanResult, ScanWarning, SkippedPath } from "../contracts.ts";
import { createFileStore, type FileStamp, type KnownFile } from "../db/files.ts";
import type { Database } from "../db/sqlite.ts";
import { createTransactionBatch, withTransaction } from "../db/transaction.ts";
import type { RepoRoot } from "./paths.ts";
import { inspectContent, isResolverConfig, MAX_CONFIG_BYTES, MAX_FILE_BYTES } from "./policy.ts";
import { isNotFound, unreadable, walkRepo, type FoundFile, type WalkEntry } from "./walk.ts";

/**
 * A file modified this close to the moment it was read may have been modified again without its
 * timestamps moving (FAT stores mtimes in 2 s steps), so its stat data proves nothing.
 */
const MTIME_GRANULARITY_MS = 2000;

const TRANSACTION_MS = 250;

export interface SourceFile {
  fileId: number;
  path: string;
  language: Language;
  source: string;
}

export interface FileIndexer {
  /** Change it to have every file parsed again, whether or not its content changed. */
  readonly version: string;
  /** Called before the first file of a scan. */
  begin?(): void;
  /**
   * Parses one file and replaces everything stored for `fileId`. The file's row is updated
   * atomically with it. Returns the syntax error to record, if any; an exception aborts the scan and
   * leaves this file as it was.
   */
  index(file: SourceFile): { parseError?: string };
  /**
   * Called after the last file, in the transaction that removes the deleted ones, unless the scan
   * was aborted. `treeState` is different from the previous scan if any file was added, removed or
   * renamed, or if a JSON file changed: imports may then lead elsewhere, even in files that were not
   * parsed.
   */
  finish?(treeState: string): ScanWarning[];
}

export interface ScanOptions {
  db: Database;
  root: RepoRoot;
  indexer: FileIndexer;
}

/** Brings the index in line with the working tree, parsing only files whose content changed. */
export function scanRepo({ db, root, indexer }: ScanOptions): ScanResult {
  const startedAt = performance.now();
  const files = createFileStore(db);
  const known = files.known();
  const gone = new Map(known);
  const touched: { id: number; stamp: FileStamp }[] = [];
  const unreadablePaths = new Set<string>();
  const unreadablePrefixes: string[] = [];
  const treeState = createHash("sha256");
  const result: ScanResult = {
    indexed: 0,
    added: 0,
    changed: 0,
    unchanged: 0,
    removed: 0,
    hashed: 0,
    parsed: 0,
    parseErrors: [],
    skipped: [],
    warnings: [],
    unsupported: 0,
    durationMs: 0,
  };

  indexer.begin?.();
  const batch = createTransactionBatch(db, TRANSACTION_MS);
  try {
    for (const entry of walkRepo(root)) {
      recordTreeState(treeState, root, entry);
      if (entry.kind === "unsupported") result.unsupported++;
      else if (entry.kind === "skipped") skip(entry.skipped, entry.mayHoldFiles);
      else scanFile(entry);
      batch.commitIfDue();
    }
  } finally {
    // Also when the scan is aborted: the files that are finished stay indexed.
    batch.commit();
  }

  withTransaction(db, () => {
    for (const { id, stamp } of touched) files.updateStamp(id, stamp);
    for (const [path, file] of gone) {
      // A locked file or directory says nothing about what it holds: keep what is known.
      if (isUnreadable(path)) continue;
      files.remove(file.id);
      result.removed++;
    }
    result.warnings = indexer.finish?.(treeState.digest("hex")) ?? [];
  });

  result.indexed = files.count();
  result.durationMs = performance.now() - startedAt;
  return result;

  function skip(skipped: SkippedPath, mayHoldFiles = false): void {
    result.skipped.push(skipped);
    if (skipped.reason !== "unreadable") return;
    unreadablePaths.add(skipped.path);
    if (mayHoldFiles) unreadablePrefixes.push(`${skipped.path}/`);
  }

  function skipTooLarge(path: string, size: number): void {
    skip({ path, reason: "too-large", detail: `${size} bytes` });
  }

  function isUnreadable(path: string): boolean {
    return (
      unreadablePaths.has(path) || unreadablePrefixes.some((prefix) => path.startsWith(prefix))
    );
  }

  function scanFile({ path, absolutePath, language, stats }: FoundFile): void {
    const previous = known.get(path);
    const isCurrentVersion = previous?.indexerVersion === indexer.version;
    if (previous && isCurrentVersion && isProvablyUnchanged(previous, stats)) {
      gone.delete(path);
      result.unchanged++;
      return;
    }
    if (stats.size > MAX_FILE_BYTES) {
      skipTooLarge(path, stats.size);
      return;
    }

    // Taken before the read: an edit during the read then shows up as a newer mtime next time.
    const stamp: FileStamp = {
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      readAtMs: Date.now(),
    };
    let content: Buffer;
    try {
      content = readFileSync(absolutePath);
    } catch (error) {
      if (!isNotFound(error)) skip(unreadable(path, error));
      return;
    }
    if (content.length > MAX_FILE_BYTES) {
      // It has grown since its size was read.
      skipTooLarge(path, content.length);
      return;
    }
    const contentHash = createHash("sha256").update(content).digest("hex");
    result.hashed++;

    const isSameContent = previous?.contentHash === contentHash;
    if (previous && isSameContent && isCurrentVersion) {
      touched.push({ id: previous.id, stamp });
      gone.delete(path);
      result.unchanged++;
      return;
    }

    const inspected = inspectContent(content);
    if (inspected.skipReason) {
      skip({ path, reason: inspected.skipReason });
      return;
    }

    const { source, lineCount } = inspected;
    const { parseError } = batch.run(() => {
      const indexerVersion = indexer.version;
      const row = { ...stamp, path, language, contentHash, lineCount, indexerVersion };
      const fileId = files.save(row);
      const outcome = indexer.index({ fileId, path, language, source });
      if (outcome.parseError !== undefined) files.setParseError(fileId, outcome.parseError);
      return outcome;
    });
    gone.delete(path);
    result.parsed++;
    if (parseError !== undefined) result.parseErrors.push({ path, message: parseError });

    if (!previous) result.added++;
    else if (isSameContent) result.unchanged++;
    else result.changed++;
  }
}

function isProvablyUnchanged(previous: KnownFile, stats: Stats): boolean {
  const settledBefore = previous.readAtMs - MTIME_GRANULARITY_MS;
  return (
    previous.size === stats.size &&
    previous.mtimeMs === stats.mtimeMs &&
    previous.ctimeMs === stats.ctimeMs &&
    stats.mtimeMs < settledBefore &&
    stats.ctimeMs < settledBefore &&
    // A read time in the future means that the clock was set back: the margin above is meaningless.
    previous.readAtMs <= Date.now()
  );
}

/**
 * Every path counts. So does the content of `tsconfig*.json` and `package.json`: two edits of the same
 * length can share all timestamps. Other JSON files, which a `tsconfig.json` may extend, count with
 * their stat data, since a repository can hold thousands of them.
 */
function recordTreeState(treeState: Hash, root: RepoRoot, entry: WalkEntry): void {
  if (entry.kind === "skipped") {
    treeState.update(`${entry.skipped.reason}\0${entry.skipped.path}\0`);
    return;
  }
  treeState.update(`${entry.path}\0`);
  if (entry.kind !== "unsupported" || !entry.path.toLowerCase().endsWith(".json")) return;
  try {
    const file = join(root.path, entry.path);
    const { size, mtimeMs, ctimeMs } = lstatSync(file);
    if (isResolverConfig(entry.path) && size <= MAX_CONFIG_BYTES) {
      treeState.update(createHash("sha256").update(readFileSync(file)).digest());
    } else {
      treeState.update(`${size}\0${mtimeMs}\0${ctimeMs}\0`);
    }
  } catch {
    treeState.update("unreadable\0");
  }
}
