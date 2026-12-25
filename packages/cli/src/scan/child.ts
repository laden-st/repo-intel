// The process that scans. The parser can end it without warning, see `isolated.ts`.
import { readFileSync } from "node:fs";

import {
  createCoreIndexer,
  openDatabase,
  openRepoRoot,
  scanRepo,
  type ScanResult,
} from "@repo-intel/core";

import { withJournal } from "./journal.ts";

/** Sent on stdin, because a command line is limited in length and visible to other users. */
export interface ScanJob {
  repo: string;
  location: string;
  journal: string;
}

/** Sent on stdout. Without a report, the process has crashed. */
export type ScanReport = { result: ScanResult } | { error: string };

if (import.meta.main) {
  const report = scan(JSON.parse(readFileSync(0, "utf8")) as ScanJob);
  process.stdout.write(JSON.stringify(report));
}

function scan({ repo, location, journal }: ScanJob): ScanReport {
  try {
    const root = openRepoRoot(repo);
    const { db } = openDatabase(location);
    try {
      const { indexer, close } = withJournal(createCoreIndexer(db, root), journal);
      try {
        return { result: scanRepo({ db, root, indexer }) };
      } finally {
        close();
      }
    } finally {
      db.close();
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
