// Stands in for `src/scan/child.ts`, to end in ways that are hard to cause. FAKE_CHILD says how.
import { mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";

const { journal } = JSON.parse(readFileSync(0, "utf8")) as { journal: string };
const {
  journalAs = "file",
  entry = "",
  report = "",
  code,
  hang,
} = JSON.parse(process.env["FAKE_CHILD"] ?? "{}") as {
  /** What is in the place of the journal. A directory cannot be read. */
  journalAs?: "file" | "directory" | "nothing";
  /** What the journal holds. */
  entry?: string;
  /** What it prints before it ends. */
  report?: string;
  code?: number;
  hang?: boolean;
};
if (journalAs === "file") writeFileSync(journal, entry);
if (journalAs === "directory") mkdirSync(journal);
writeSync(1, report);
if (hang) setInterval(() => {}, 1000);
else process.exit(code);
