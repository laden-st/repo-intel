import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { basename, dirname, posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { IndexResult, ScanResult } from "../contracts.ts";
import { locateIndex } from "../db/location.ts";
import { IndexBusyError } from "../db/lock.ts";
import { relativeInside, type RepoRoot } from "../fs/paths.ts";
import { InterruptedError } from "./isolated.ts";
import { SCAN_DIRECTORY_PREFIX } from "./temporary.ts";
import { watchTree, type TreeWatcher } from "./tree-watcher.ts";
import { updateIndex, type UpdateIndexOptions } from "./update.ts";

/** An update starts when nothing has changed for this long: a checkout changes many files. */
const QUIET_MS = 200;
/** But it does not wait longer than this for a repository that never comes to rest. */
const MAX_WAIT_MS = 2000;
/** How often to try again while another program updates the index. */
const RETRY_MS = 1000;
/** Ctrl+C reaches the process that scans as well, which can end before the signal of this one aborts. */
const SIGNAL_DELAY_MS = 500;

export interface WatchIndexOptions extends Omit<UpdateIndexOptions, "isPaused"> {
  /** Gets the result of every update, also if it found nothing to do. */
  onUpdate: (result: IndexResult) => void;
}

/**
 * Brings the index up to date, and again whenever something in the repository changes, until the signal
 * aborts. It then has stopped everything that it started. Rejects if the first update fails, if the
 * repository is gone or if it cannot be watched; other problems go to `log`, and the next change is another
 * chance.
 *
 * What the system reports only starts an update, which then looks at the whole repository.
 */
export async function watchIndex(options: WatchIndexOptions): Promise<void> {
  const { root, dbPath, signal, log, onUpdate } = options;
  const changes = createChanges();
  let { loadEmbedder } = options;
  let ignored: ReadonlySet<string> = new Set();
  let watcher: TreeWatcher | undefined;

  const update = async ({ withVectors }: { withVectors: boolean }): Promise<void> => {
    const result = await updateWhenFree({
      ...options,
      loadEmbedder: withVectors ? loadEmbedder : undefined,
      isPaused: changes.arePending,
    });
    onUpdate(result);
    if (result.embedError !== null && !signal.aborted) {
      // It would fail again after every change, and could try to download the model each time.
      loadEmbedder = undefined;
      log("Going on without embedding anything, until this is started again");
    }
    const nowIgnored = findIgnored(result.scan);
    if (isEqual(ignored, nowIgnored)) return;
    ignored = nowIgnored;
    // Changes in places that did not count until now were not noticed.
    changes.report();
  };

  try {
    // Vectors can take long, and nothing is watched yet.
    await update({ withVectors: false });
    const isOwn = createOwnFilter(root, locateIndex(root, dbPath));
    const isIrrelevant = (path: string): boolean => isOwn(path) || isInside(ignored, path);
    watcher = watchTree(root, isIrrelevant, changes.report);
    log(`Watching ${root.path} for changes`);
    changes.report();
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- One update after the other.
      await changes.settle(signal);
      // Before the scan. What changes in between is either seen by the scan or reported.
      watcher.refresh();
      const startedAt = performance.now();
      try {
        // oxlint-disable-next-line no-await-in-loop -- As above.
        await update({ withVectors: true });
      } catch (error) {
        if (signal.aborted || !existsSync(root.path)) throw error;
        log(`The index was not updated: ${error instanceof Error ? error.message : String(error)}`);
        if (error instanceof InterruptedError) changes.report();
      }
      // Something that changes all the time gets half of the time at most.
      const pauseMs = Math.min(performance.now() - startedAt, MAX_WAIT_MS);
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await sleep(pauseMs, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) return;
    if (watcher && !existsSync(root.path)) {
      throw new Error(`${root.path} does not exist any more`, { cause: error });
    }
    throw error;
  } finally {
    watcher?.close();
  }

  /** Waits as long as another program updates the index. */
  async function updateWhenFree(updateOptions: UpdateIndexOptions): Promise<IndexResult> {
    for (let isTold = false; ; isTold = true) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- One attempt after the other.
        return await updateIndex(updateOptions);
      } catch (error) {
        if (error instanceof InterruptedError) {
          // oxlint-disable-next-line no-await-in-loop -- Only to learn whether this process is to end too.
          await sleep(SIGNAL_DELAY_MS, undefined, { signal });
        }
        if (!(error instanceof IndexBusyError)) throw error;
        if (!isTold) log("Another program is updating the index. Waiting until it has finished");
      }
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await sleep(RETRY_MS, undefined, { signal });
    }
  }
}

interface Changes {
  /** Something has changed. */
  report(this: void): void;
  /** Whether something has changed since the last `settle()`. */
  arePending(this: void): boolean;
  /** Waits for a change, and then until there are no more of them for a moment. */
  settle(signal: AbortSignal): Promise<void>;
}

function createChanges(): Changes {
  const events = new EventEmitter();
  let firstAt: number | undefined;
  let lastAt = 0;
  return {
    report() {
      lastAt = performance.now();
      firstAt ??= lastAt;
      events.emit("change");
    },
    arePending: () => firstAt !== undefined,
    async settle(signal) {
      signal.throwIfAborted();
      if (firstAt === undefined) await once(events, "change", { signal });
      for (;;) {
        const until = Math.min(lastAt + QUIET_MS, (firstAt ?? lastAt) + MAX_WAIT_MS);
        const waitMs = until - performance.now();
        if (waitMs <= 0) break;
        // oxlint-disable-next-line no-await-in-loop -- Each change can move the end.
        await sleep(waitMs, undefined, { signal });
      }
      firstAt = undefined;
    },
  };
}

/** Files and directories that the scan has left out because of their names. */
function findIgnored({ skipped }: ScanResult): ReadonlySet<string> {
  return new Set(skipped.filter(({ reason }) => reason === "ignored").map(({ path }) => path));
}

function isEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && a.isSubsetOf(b);
}

/** Whether a path, or a directory that it is in, is one of these. */
function isInside(paths: ReadonlySet<string>, path: string): boolean {
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
    if (paths.has(path.slice(0, end))) return true;
  }
  return false;
}

/** Recognizes what an update itself writes, if that is in the repository: it would start the next one. */
function createOwnFilter(root: RepoRoot, location: string): (path: string) => boolean {
  const directory = relativeInside(root.path, dirname(location));
  const index = directory === undefined ? undefined : posix.join(directory, basename(location));
  return (path) =>
    (index !== undefined && path.startsWith(index) && isSuffix(path.slice(index.length))) ||
    path.split("/").some((name) => name.startsWith(SCAN_DIRECTORY_PREFIX));
}

/** Whether SQLite, or the lock, adds this to the name of an index. */
function isSuffix(text: string): boolean {
  return /^(?:-lock)?(?:-wal|-shm|-journal)?$/.test(text);
}
