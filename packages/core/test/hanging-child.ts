// Scans like `src/scan/child.ts`, but never gets out of the files named in HANG_ON, or of `finish()`.
import { readFileSync } from "node:fs";

import { createCoreIndexer, openDatabase, openRepoRoot, scanRepo } from "../src/index.ts";
import type { ScanJob } from "../src/scan/child.ts";
import { withJournal } from "../src/scan/journal.ts";

const { repo, location, journal } = JSON.parse(readFileSync(0, "utf8")) as ScanJob;
const names = JSON.parse(process.env["HANG_ON"] ?? "[]") as string[];

/** Like native code that does not return: nothing else in the process gets a turn. */
function hangOn(name: string): void {
  if (names.includes(name)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const root = openRepoRoot(repo);
const { db } = openDatabase(location);
const core = createCoreIndexer(db, root);
const { indexer, heartbeat } = withJournal(
  {
    ...core,
    index(file) {
      hangOn(file.path);
      return core.index(file);
    },
    finish(...args) {
      hangOn("finish()");
      return core.finish?.(...args) ?? [];
    },
  },
  journal,
);
process.stdout.write(JSON.stringify({ result: scanRepo({ db, root, indexer, heartbeat }) }));
