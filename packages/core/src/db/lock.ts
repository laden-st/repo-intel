import { closeSync, lstatSync, openSync, readSync } from "node:fs";

import { Database } from "./sqlite.ts";

const SQLITE_BUSY = 5;
/** At the end of a journal that names another file, as SQLite writes it for a transaction in several databases. */
const JOURNAL_WITH_NAME = Buffer.from("d9d505f920a163d7", "hex");

/** Another program, or this one, is updating the index. */
export class IndexBusyError extends Error {
  override readonly name = "IndexBusyError";

  constructor() {
    super("The index is being updated by another program. Try again when that has finished");
  }
}

/**
 * Lets only one program at a time update an index, whatever starts the update. Returns what ends that, or
 * throws an `IndexBusyError` at once.
 *
 * The lock is a transaction on an empty database next to the index. The system gives it back when a
 * process ends in any way, so a program that was killed cannot leave a lock behind, as it would with a file
 * that only has to exist. The index itself cannot be locked for so long: the process that scans writes to it.
 */
export function lockIndex(location: string): () => void {
  const path = `${location}-lock`;
  // Nothing is ever written to it. SQLite deletes a journal next to an empty database; next to another one, it
  // would play it back and open the file that it names.
  if (hasContent(path)) {
    throw new Error(
      `${path} is not from this program. Delete all files whose names start like that`,
    );
  }
  const db = new Database(path, { timeout: 0 });
  try {
    db.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
    // A process that was killed while it made the index leaves a journal, which SQLite plays back. But it would
    // also open the file that a journal names.
    if (endsWith(`${location}-journal`, JOURNAL_WITH_NAME)) {
      throw new Error(
        `${location}-journal is not from this program. Delete it, and the index with it`,
      );
    }
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) throw new IndexBusyError();
    throw error;
  }
  return () => db.close();
}

function hasContent(path: string): boolean {
  return getSize(path) > 0;
}

function endsWith(path: string, expected: Buffer): boolean {
  const start = getSize(path) - expected.length;
  if (start < 0) return false;
  const descriptor = openSync(path, "r");
  try {
    const end = Buffer.alloc(expected.length);
    readSync(descriptor, end, 0, end.length, start);
    return end.equals(expected);
  } finally {
    closeSync(descriptor);
  }
}

function getSize(path: string): number {
  return lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
}
