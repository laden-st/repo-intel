import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { createCoreIndexer } from "../ast/indexer.ts";
import { ScanResultSchema, type ScanResult } from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import type { RepoRoot } from "../fs/paths.ts";
import { recordUnparsable } from "../fs/scan.ts";
import type { ScanJob, ScanReport } from "./child.ts";
import { readJournal, type JournalEntry } from "./journal.ts";

const CHILD = fileURLToPath(new URL("child.ts", import.meta.url));
const CRASH_MESSAGE = "Parser crashed (native stack overflow or fatal error)";

/** Files that may crash the parser in one scan. Each costs the start of a process. */
const MAX_CRASHES = 50;

/** What Windows reports for a process that was closed with Ctrl+C. */
const WINDOWS_CONTROL_C = 0xc000013a;
/** Signals that come from outside and say nothing about the file that was being parsed. */
const EXTERNAL_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set(["SIGINT", "SIGTERM", "SIGHUP"]);

export interface IsolatedScanOptions {
  /** An open connection to the index; no transaction may be open. */
  db: Database;
  location: string;
  root: RepoRoot;
  signal: AbortSignal;
  /** Gets a line for each file that crashed the parser. */
  log: (message: string) => void;
  /** Only tests change these. */
  maxCrashes?: number;
  child?: string;
}

/** Someone stopped the scan. */
export class InterruptedError extends Error {
  override readonly name = "InterruptedError";

  constructor() {
    super("Interrupted. What was finished is kept; run the command again to go on");
  }
}

/**
 * Scans in a child process, because a deeply nested file overflows the native stack of the parser and
 * ends the process, which nothing can catch. When that happens, the file is stored with an error, so
 * that no scan parses it again until it changes, and another process goes on with the rest. The index
 * is updated by whichever process finishes; what the others had committed is kept.
 *
 * Rejects with `InterruptedError` if the signal aborts or if the child is stopped from outside.
 */
export async function scanIsolated({
  db,
  location,
  root,
  signal,
  log,
  maxCrashes = MAX_CRASHES,
  child = CHILD,
}: IsolatedScanOptions): Promise<{ result: ScanResult; restarts: number }> {
  const startedAt = performance.now();
  const directory = mkdtempSync(join(tmpdir(), "repo-intel-scan-"));
  /** Files that an earlier process worked on, by path. */
  const earlier = new Map<string, JournalEntry>();
  const crashed = new Set<string>();
  try {
    for (let restarts = 0; ; restarts++) {
      const journal = join(directory, `${restarts}.jsonl`);
      // oxlint-disable-next-line no-await-in-loop -- Each process continues where the last one ended.
      const outcome = await runChild(child, { repo: root.path, location, journal }, signal);
      if ("report" in outcome) {
        if ("error" in outcome.report) throw new Error(outcome.report.error);
        const last = outcome.report.result;
        const seen = new Set(readJournal(journal).finished.map(({ path }) => path));
        for (const path of seen) earlier.delete(path);
        const durationMs = performance.now() - startedAt;
        return { result: { ...addEarlier(db, last, [...earlier.values()]), durationMs }, restarts };
      }

      const { finished, current } = readJournal(journal);
      const file = outcome.isCrash ? current : undefined;
      if (!file) throw new Error(`The scan ended unexpectedly (${outcome.ending})`);
      const key = `${file.path}\0${file.contentHash}`;
      if (crashed.has(key)) {
        throw new Error(`The scan crashed twice on ${file.path} (${outcome.ending})`);
      }
      crashed.add(key);
      log(`The parser crashed on ${file.path} (${outcome.ending}); going on without this file`);
      for (const entry of [...finished, file]) earlier.set(entry.path, entry);
      const indexer = createCoreIndexer(db, root);
      // If the file has changed or is gone, the next process handles it like any other.
      recordUnparsable({ db, root, indexer }, { ...file, parseError: CRASH_MESSAGE });
      if (crashed.size >= maxCrashes) {
        throw new Error(
          `The parser crashed on ${maxCrashes} files. They are marked and will be left out: run the command again to go on`,
        );
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

type ChildOutcome =
  | { report: ScanReport }
  /** `isCrash`: native code ended the process, so the file it worked on is to blame. */
  | { ending: string; isCrash: boolean };

async function runChild(script: string, job: ScanJob, signal: AbortSignal): Promise<ChildOutcome> {
  if (signal.aborted) throw new InterruptedError();
  const child = spawn(process.execPath, [script], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const stop = (): void => void child.kill();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const exit = new Promise<{ code: number | null; name: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, name) => resolve({ code, name }));
      },
    );
    // The child may be gone before it has read its job. Its exit code tells more than this error.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(job));
    const [output, { code, name }] = await Promise.all([text(child.stdout), exit]);
    // Ctrl+C reaches both processes, and the child may be gone before this one has noticed.
    const wasStopped = name ? EXTERNAL_SIGNALS.has(name) : code === WINDOWS_CONTROL_C;
    if (signal.aborted || wasStopped) throw new InterruptedError();
    if (code === 0) return { report: parseReport(output) };
    // 1 is an exception in JavaScript, which is a bug of ours and not of the file.
    const isCrash = code !== 1;
    return { ending: name ?? `exit code 0x${(code ?? 0).toString(16).toUpperCase()}`, isCrash };
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function parseReport(output: string): ScanReport {
  try {
    const report = JSON.parse(output) as ScanReport;
    return "error" in report ? report : { result: ScanResultSchema.parse(report.result) };
  } catch (error) {
    throw new Error("The scan process ended without a valid report", { cause: error });
  }
}

/**
 * The last process counts files that an earlier one had stored as unchanged. This puts them back where
 * they belong, so that a scan with restarts reports the same as one without.
 */
function addEarlier(db: Database, last: ScanResult, earlier: readonly JournalEntry[]): ScanResult {
  if (earlier.length === 0) return last;
  const result = { ...last, parseErrors: [...last.parseErrors] };
  const select = db.prepare("SELECT content_hash, parse_error FROM files WHERE path = ?");
  for (const { path, contentHash, change } of earlier) {
    const row = select.get(path);
    // Changed again or deleted since: then the last process has counted it.
    if (row?.["content_hash"] !== contentHash) continue;
    result.unchanged--;
    result[change]++;
    result.parsed++;
    if (row["parse_error"] !== null) {
      result.parseErrors.push({ path, message: String(row["parse_error"]) });
    }
  }
  result.hashed = Math.max(result.hashed, result.parsed);
  result.parseErrors.sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));
  return result;
}
