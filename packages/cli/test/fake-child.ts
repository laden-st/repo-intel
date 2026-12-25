// Stands in for `src/scan/child.ts`, to end in ways that are hard to cause. FAKE_CHILD says how.
import { readFileSync, writeFileSync, writeSync } from "node:fs";

const { journal } = JSON.parse(readFileSync(0, "utf8")) as { journal: string };
const {
  entry = "",
  report = "",
  code,
  hang,
} = JSON.parse(process.env["FAKE_CHILD"] ?? "{}") as {
  /** What the journal holds. */
  entry?: string;
  /** What it prints before it ends. */
  report?: string;
  code?: number;
  hang?: boolean;
};
writeFileSync(journal, entry);
writeSync(1, report);
if (hang) setInterval(() => {}, 1000);
else process.exit(code);
