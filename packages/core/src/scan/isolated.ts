import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { extname, join } from "node:path";
import { text } from "node:stream/consumers";

import { createCoreIndexer } from "../ast/indexer.ts";
import { ScanResultSchema, type ScanResult } from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import type { RepoRoot } from "../fs/paths.ts";
import { recordUnparsable } from "../fs/scan.ts";
import type { ScanJob, ScanReport } from "./child.ts";
import { getJournalSize, readJournal, type JournalEntry } from "./journal.ts";
import { createScanDirectory } from "./temporary.ts";

/** Next to this file, and like it either the source or what the build has made of it. */
const CHILD = join(import.meta.dirname, `child${extname(import.meta.filename)}`);
const CRASH_MESSAGE = "Parser crashed (native stack overflow or fatal error)";
const TIMEOUT_MESSAGE = "Indexing timed out (no result within the time limit)";

/** What can go wrong with a file, and how to say it. */
const PROBLEMS = {
  crash: { parseError: CRASH_MESSAGE, event: "The parser crashed on", verb: "crashed" },
  timeout: { parseError: TIMEOUT_MESSAGE, event: "Indexing took too long for", verb: "timed out" },
} as const;

/** Files that may crash the parser in one scan. Each costs the start of a process. */
const MAX_CRASHES = 50;
/** Files that may time out in one scan. Each costs `FILE_TIMEOUT_MS` as well. */
const MAX_TIMEOUTS = 5;

/**
 * For one file. Real ones take less than 0.1 s. 2 MiB of imports that lead nowhere would take about
 * 40 s, or more than this if they all name a package of the repository.
 */
const FILE_TIMEOUT_MS = 60_000;
/** For everything else, where a heartbeat is due every second. */
const IDLE_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 1000;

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
  /** Gets a line for each file that crashed the parser or took too long. */
  log: (message: string) => void;
  /** Only tests change these. */
  maxCrashes?: number;
  maxTimeouts?: number;
  fileTimeoutMs?: number;
  idleTimeoutMs?: number;
  pollIntervalMs?: number;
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
 * A file that takes too long is treated in the same way. If the child makes no progress while it is not
 * working on a file, none is to blame, and the scan fails.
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
  maxTimeouts = MAX_TIMEOUTS,
  fileTimeoutMs = FILE_TIMEOUT_MS,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
  child = CHILD,
}: IsolatedScanOptions): Promise<{ result: ScanResult; restarts: number }> {
  const startedAt = performance.now();
  const directory = createScanDirectory(log);
  const time = { fileTimeoutMs, idleTimeoutMs, pollIntervalMs };
  /** Files that an earlier process worked on, by path. */
  const earlier = new Map<string, JournalEntry>();
  /** Files that are to be left out, whatever went wrong with them, by path and content. */
  const marked = new Set<string>();
  const counts = { crash: 0, timeout: 0 };
  const limits = { crash: maxCrashes, timeout: maxTimeouts };
  try {
    for (let restarts = 0; ; restarts++) {
      const journal = join(directory, `${restarts}.jsonl`);
      // oxlint-disable-next-line no-await-in-loop -- Each process continues where the last one ended.
      const outcome = await runChild(child, { repo: root.path, location, journal }, signal, time);
      if ("report" in outcome) {
        if ("error" in outcome.report) throw new Error(outcome.report.error);
        const last = outcome.report.result;
        const seen = new Set(readJournal(journal).finished.map(({ path }) => path));
        for (const path of seen) earlier.delete(path);
        const durationMs = performance.now() - startedAt;
        return { result: { ...addEarlier(db, last, [...earlier.values()]), durationMs }, restarts };
      }

      const { problem, file, ending } = outcome;
      const { parseError, event, verb } = PROBLEMS[problem];
      const key = `${file.path}\0${file.contentHash}`;
      if (marked.has(key)) throw new Error(`The scan ${verb} twice on ${file.path} (${ending})`);
      marked.add(key);
      log(`${event} ${file.path} (${ending}); going on without this file`);
      for (const entry of [...readJournal(journal).finished, file]) earlier.set(entry.path, entry);
      const indexer = createCoreIndexer(db, root);
      // If the file has changed or is gone, the next process handles it like any other.
      recordUnparsable({ db, root, indexer }, { ...file, parseError });
      if (++counts[problem] >= limits[problem]) {
        throw new Error(
          `${event} ${limits[problem]} files. They are marked and will be left out: run the command again to go on`,
        );
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

type ChildOutcome =
  | { report: ScanReport }
  /** The process ended because of this file. */
  | { problem: keyof typeof PROBLEMS; file: JournalEntry; ending: string };

/** Fails if the process ended without a report and no file is to blame. */
async function runChild(
  script: string,
  job: ScanJob,
  signal: AbortSignal,
  time: TimeLimits,
): Promise<ChildOutcome> {
  if (signal.aborted) throw new InterruptedError();
  const child = spawn(process.execPath, [script], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const exit = Promise.withResolvers<ChildExit>();
  child.once("error", exit.reject);
  child.once("close", (code, name) => exit.resolve({ code, name }));
  const stop = (): void => void child.kill();
  signal.addEventListener("abort", stop, { once: true });

  let stall: Stall | undefined;
  const findStall = createWatchdog(job.journal, time);
  const timer = setInterval(() => {
    try {
      stall = findStall();
      if (!stall) return;
      clearInterval(timer);
    } catch (error) {
      // Nobody else would catch it, and it would end this process.
      exit.reject(error);
    }
    // Not the default signal, which means that someone stopped the scan.
    child.kill("SIGKILL");
  }, time.pollIntervalMs);

  try {
    // The child may be gone before it has read its job. Its exit code tells more than this error.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(job));
    const [output, ended] = await Promise.all([text(child.stdout), exit.promise]);
    const meaning = classifyExit(ended, signal.aborted, stall !== undefined);
    if (meaning === "interrupted") throw new InterruptedError();
    if (meaning === "report") return { report: parseReport(output) };
    if (meaning === "timeout" && stall) {
      const { file, limitMs } = stall;
      const ending = `no progress for ${limitMs / 1000} s`;
      if (file) return { problem: "timeout", file, ending };
      throw new Error(`The scan timed out while no file was being indexed (${ending})`);
    }
    const { code, name } = ended;
    const ending = name ?? `exit code 0x${(code ?? 0).toString(16).toUpperCase()}`;
    const file = meaning === "crash" ? readJournal(job.journal).current : undefined;
    if (file) return { problem: "crash", file, ending };
    throw new Error(`The scan ended unexpectedly (${ending})`);
  } finally {
    clearInterval(timer);
    signal.removeEventListener("abort", stop);
  }
}

interface ChildExit {
  code: number | null;
  name: NodeJS.Signals | null;
}

/** What the end of a process means. The order counts, because several things can happen at once. */
export function classifyExit(
  { code, name }: ChildExit,
  isAborted: boolean,
  hasTimedOut: boolean,
): "interrupted" | "report" | "timeout" | "crash" | "failure" {
  // Ctrl+C reaches both processes, and the child may be gone before this one has noticed.
  const wasStopped = name ? EXTERNAL_SIGNALS.has(name) : code === WINDOWS_CONTROL_C;
  if (isAborted || wasStopped) return "interrupted";
  // Also if the time was up at the last moment: the scan is complete.
  if (code === 0) return "report";
  if (hasTimedOut) return "timeout";
  // 1 is an exception in JavaScript, which is a bug of ours and not of the file.
  return code === 1 ? "failure" : "crash";
}

interface TimeLimits {
  fileTimeoutMs: number;
  idleTimeoutMs: number;
  pollIntervalMs: number;
}

interface Stall {
  /** What the process is working on; undefined between files. */
  file: JournalEntry | undefined;
  limitMs: number;
}

/**
 * Tells whether a process has stopped making progress, which shows in its journal. Call the result every
 * `pollIntervalMs`: it counts its calls, because a clock goes on while the computer sleeps.
 */
export function createWatchdog(
  journal: string,
  { fileTimeoutMs, idleTimeoutMs, pollIntervalMs }: TimeLimits,
): () => Stall | undefined {
  let size = 0;
  let silentMs = 0;
  let stall: Stall | undefined;
  return () => {
    const newSize = getJournalSize(journal);
    if (newSize !== size) {
      size = newSize;
      silentMs = 0;
      stall = undefined;
      return undefined;
    }
    silentMs += pollIntervalMs;
    if (silentMs < Math.min(fileTimeoutMs, idleTimeoutMs)) return undefined;
    if (!stall) {
      // Once is enough: the answer cannot change before the journal grows.
      const { current } = readJournal(journal);
      stall = { file: current, limitMs: current ? fileTimeoutMs : idleTimeoutMs };
    }
    // If it has grown just now, the next call notices.
    return silentMs >= stall.limitMs && getJournalSize(journal) === size ? stall : undefined;
  };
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
