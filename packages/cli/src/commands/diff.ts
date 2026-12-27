import {
  DiffImpactSchema,
  getDiffImpact,
  locateIndex,
  openExistingIndex,
  openRepoRoot,
  type DiffImpact,
} from "@repo-intel/core";

import type { DiffCommand } from "../args.ts";
import { withInterrupt } from "../interrupt.ts";
import { EXIT_INTERRUPTED, log, writeJson, writeText } from "../output.ts";

const LETTERS = { added: "A", modified: "M", deleted: "D" } as const;

export async function runDiff(options: DiffCommand): Promise<number> {
  const root = openRepoRoot(options.repo);
  const { db } = openExistingIndex(locateIndex(root, options.db), { vectorExtension: false });
  const { base, depth: maxDepth, includeTypeOnly } = options;
  return withInterrupt(async (signal) => {
    try {
      const result = await getDiffImpact({ db, root, base, maxDepth, includeTypeOnly, signal });
      if (options.json) writeJson(DiffImpactSchema, result);
      else writeText(describe(result));
      return 0;
    } catch (error) {
      if (!signal.aborted) throw error;
      log("Interrupted");
      return EXIT_INTERRUPTED;
    } finally {
      db.close();
    }
  });
}

function describe({ base, changed, impacted }: DiffImpact): string {
  const commit = base.slice(0, 10);
  if (changed.length === 0) return `Nothing that the index knows has changed since ${commit}`;
  return [
    `Changed since ${commit}:`,
    ...changed.map(({ path, change, isKnown }) => {
      const note = isKnown ? "" : "  (not in the index: what depends on it is not known)";
      return `${LETTERS[change]}  ${path}${note}`;
    }),
    "",
    impacted.length === 0 ? "Nothing else depends on that" : "Can be affected:",
    ...impacted.map(({ path, depth }) => `${depth}  ${path}`),
  ].join("\n");
}
