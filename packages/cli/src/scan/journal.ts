import { closeSync, openSync, readFileSync, writeSync } from "node:fs";

import type { FileChange, FileIndexer, SourceFile } from "@repo-intel/core";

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
 * An entry is written without its line end, which follows when the file is done.
 */
export function withJournal(
  indexer: FileIndexer,
  location: string,
): { indexer: FileIndexer; close(): void } {
  const descriptor = openSync(location, "a");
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
    close: () => closeSync(descriptor),
  };
}

export function readJournal(location: string): Journal {
  const lines = readFileSync(location, "utf8").split("\n");
  const last = lines.pop();
  const finished = lines.map(parseEntry).filter((entry) => entry !== undefined);
  const current = last ? parseEntry(last) : undefined;
  return current ? { finished, current } : { finished };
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
