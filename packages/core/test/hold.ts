// Loaded with `--import` before a program whose first scan a test interrupts. It holds the process that
// scans in the middle of `src/many/` until a signal ends it, so that no machine is too fast for the test.
// See `isHeld` in `processes.ts`. Everything else that loads this runs as usual.

import fs, { writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

/** The file of `src/many/` that is read when enough of them are to be stored. */
const HELD_AFTER = 100;
/** Longer than `TRANSACTION_MS` in `src/fs/scan.ts`: what was read before is then committed. */
const COMMIT_MS = 300;
/** Less than the limits of the scan and of the test, so that a signal that does not come is noticed here. */
const LIMIT_MS = 45_000;
const MANY_FILE = /[\\/]src[\\/]many[\\/]f\d+\.ts$/;

const marker = process.env["REPO_INTEL_HOLD_MARKER"];
if (marker && basename(process.argv[1] ?? "") === "child.ts") holdScan(marker);

function holdScan(location: string): void {
  const original = fs.readFileSync;
  let reads = 0;
  const readFileSync = (...args: Parameters<typeof original>) => {
    if (typeof args[0] === "string" && MANY_FILE.test(args[0])) {
      reads++;
      if (reads === HELD_AFTER) sleepSync(COMMIT_MS);
      if (reads === HELD_AFTER + 1) {
        // Not to stderr, which the tests compare.
        writeFileSync(location, "");
        sleepSync(LIMIT_MS);
        writeSync(2, "HOLD: no signal came\n");
        process.exit(98);
      }
    }
    return original(...args);
  };
  Object.assign(fs, { readFileSync });
  // For `import { readFileSync } from "node:fs"`.
  syncBuiltinESMExports();
}

/** Nothing else in the process gets a turn, but a signal without a handler still ends it. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
