import { closeSync, openSync, readFileSync, statSync, writeSync } from "node:fs";

import type { FileChange, FileIndexer, SourceFile } from "../fs/scan.ts";
import { isNotFound } from "../fs/walk.ts";

const HEARTBEAT_INTERVAL_MS = 1000;
/** Not an entry, so whoever reads the journal passes over it. */
const HEARTBEAT = `${JSON.stringify({ heartbeat: true })}\n`;

export type JournalEntry = Pick<SourceFile, "path" | "contentHash" | "change">;

export interface Journal {
  /** Files that were stored, though the last ones may not have been committed. */
  finished: JournalEntry[];
  /** The file that was being indexed when the process ended. */
  current?: JournalEntry;
}

/**
 * Makes an indexer note in a file what it is working on. The writes are synchronous: when the parser
 * overflows the stack, the process is gone at once, and nothing that waits to be sent gets out.
 *
 * An entry is written without its line end, which follows when the file is done. Between files,
 * `heartbeat()` makes the journal grow about once a second, however often it is called.
 */
export function withJournal(
  indexer: FileIndexer,
  location: string,
): { indexer: FileIndexer; heartbeat(): void; close(): void } {
  const descriptor = openSync(location, "a");
  let beatAt = Number.NEGATIVE_INFINITY;
  return {
    indexer: {
      ...indexer,
      index(file) {
        const { path, contentHash, change } = file;
        writeSync(descriptor, JSON.stringify({ path, contentHash, change } satisfies JournalEntry));
        const outcome = indexer.index(file);
        writeSync(descriptor, "\n");
        return outcome;
      },
    },
    heartbeat() {
      const now = performance.now();
      if (now - beatAt < HEARTBEAT_INTERVAL_MS) return;
      beatAt = now;
      writeSync(descriptor, HEARTBEAT);
    },
    close: () => closeSync(descriptor),
  };
}

export function readJournal(location: string): Journal {
  let content: string;
  try {
    content = readFileSync(location, "utf8");
  } catch (error) {
    // The process may have ended before it came to create it.
    if (isNotFound(error)) return { finished: [] };
    throw error;
  }
  const lines = content.split("\n");
  const last = lines.pop();
  const finished = lines.map(parseEntry).filter((entry) => entry !== undefined);
  const current = last ? parseEntry(last) : undefined;
  return current ? { finished, current } : { finished };
}

/** Grows with everything that the process does. Costs the same however long the journal is. */
export function getJournalSize(location: string): number {
  return statSync(location, { throwIfNoEntry: false })?.size ?? 0;
}

const CHANGES: ReadonlySet<unknown> = new Set<FileChange>(["added", "changed", "unchanged"]);

function parseEntry(line: string): JournalEntry | undefined {
  try {
    const entry = JSON.parse(line) as Partial<JournalEntry> | null;
    const isValid =
      typeof entry?.path === "string" &&
      typeof entry.contentHash === "string" &&
      CHANGES.has(entry.change);
    return isValid ? (entry as JournalEntry) : undefined;
  } catch {
    // The process ended in the middle of the write.
    return undefined;
  }
}
