// The process that scans. The parser can end it without warning, see `isolated.ts`.
import { readFileSync } from "node:fs";

import { createCoreIndexer } from "../ast/indexer.ts";
import type { ScanResult } from "../contracts.ts";
import { openDatabase } from "../db/open.ts";
import { openRepoRoot } from "../fs/paths.ts";
import { scanRepo } from "../fs/scan.ts";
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
      const { indexer, heartbeat, close } = withJournal(createCoreIndexer(db, root), journal);
      try {
        return { result: scanRepo({ db, root, indexer, heartbeat }) };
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
