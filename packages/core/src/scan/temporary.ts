import { lstatSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isNotFound } from "../fs/walk.ts";

export const SCAN_DIRECTORY_PREFIX = "repo-intel-scan-";
/** What `mkdtemp` makes of the prefix, and what a scan puts into such a directory. */
const DIRECTORY_NAME = /^repo-intel-scan-[A-Za-z0-9]{6}$/;
const JOURNAL_NAME = /^\d+\.jsonl$/;
/**
 * The journal of a running scan grows every second, or is given up after 60 s. But a scan can be halted, or its
 * computer sleep, and must find its journal again. What waits here is tiny.
 */
const ABANDONED_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Makes a directory for the journals of one scan. A scan that was killed, such as by a second Ctrl+C, could
 * not remove its own, so this one does it.
 */
export function createScanDirectory(log: (message: string) => void, parent = tmpdir()): string {
  // A scan does not need any of this, so a failure is only reported.
  const attempt = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      // Gone already: another process was faster.
      if (!isNotFound(error)) log(`Could not clean up ${parent}: ${(error as Error).message}`);
    }
  };
  attempt(() => {
    for (const name of readdirSync(parent)) {
      if (DIRECTORY_NAME.test(name)) attempt(() => removeIfAbandoned(join(parent, name)));
    }
  });
  return mkdtempSync(join(parent, SCAN_DIRECTORY_PREFIX));
}

/** Leaves alone what belongs to someone else, is in use, or holds anything that is not from a scan. */
function removeIfAbandoned(directory: string): void {
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || !isOwn(stats)) return;
  const names = readdirSync(directory);
  if (!names.every((name) => JOURNAL_NAME.test(name))) return;
  const journals = names.map((name) => join(directory, name));
  const found = journals.map((path) => lstatSync(path));
  if (!found.every((file) => file.isFile())) return;
  const changedAt = Math.max(...[stats, ...found].map(({ mtimeMs }) => mtimeMs));
  if (Date.now() - changedAt < ABANDONED_AFTER_MS) return;
  for (const path of journals) unlinkSync(path);
  rmdirSync(directory);
}

/** The temporary directory can belong to all users. Windows gives each one their own. */
function isOwn({ uid }: Stats): boolean {
  return process.getuid === undefined || process.getuid() === uid;
}
