import {
  CitationResultSchema,
  CodeSymbolSchema,
  ExportResolutionSchema,
  FileDependencySchema,
  FileDependentSchema,
  findImportCycles,
  findSymbols,
  getFileDependencies,
  getFileDependents,
  getImpactRadius,
  getIndexStatus,
  ImpactedFileSchema,
  ImportCycleSchema,
  IndexStatusSchema,
  openRepoRoot,
  resolveExportChain,
  resolveInRepo,
  validateCitation,
  type ExportResolution,
  type IndexStatus,
  type OpenedDatabase,
  type RepoRoot,
} from "@repo-intel/core";

import type { QueryCommand } from "../args.ts";
import { locateIndex, openExisting } from "../location.ts";
import { writeJson, writeText } from "../output.ts";

/** The commands that only read the index and need no model. */
export function runQuery(options: QueryCommand): number {
  const root = openRepoRoot(options.repo);
  const opened = openExisting(locateIndex(root, options.db));
  try {
    const { write, exitCode = 0 } = answer(options, opened, root);
    write(options.json);
    return exitCode;
  } finally {
    opened.db.close();
  }
}

interface Answer {
  write(asJson: boolean): void;
  exitCode?: number;
}

function answer(options: QueryCommand, { db, vectors }: OpenedDatabase, root: RepoRoot): Answer {
  switch (options.command) {
    case "status":
      return toAnswer(IndexStatusSchema, getIndexStatus(db, vectors), describeStatus);
    case "symbol": {
      const { query, limit } = options;
      const symbols = findSymbols(db, query, limit === undefined ? {} : { limit });
      return toAnswer(CodeSymbolSchema.array(), symbols, (found) =>
        list(found, ({ path, startLine, kind, signature, parentName }) => {
          const owner = parentName === null ? "" : `  (in ${parentName})`;
          return `${path}:${startLine}  ${kind}  ${signature}${owner}`;
        }),
      );
    }
    case "deps": {
      const { path } = resolveInRepo(root, options.path);
      return toAnswer(
        FileDependencySchema.array(),
        getFileDependencies(db, path, options),
        (found) =>
          list(
            found,
            (entry) =>
              `${entry.line}  ${entry.specifier} -> ${entry.path ?? entry.resolution}${typeOnly(entry)}`,
          ),
      );
    }
    case "dependents": {
      const { path } = resolveInRepo(root, options.path);
      return toAnswer(FileDependentSchema.array(), getFileDependents(db, path, options), (found) =>
        list(found, (entry) => `${entry.path}:${entry.line}  ${entry.specifier}${typeOnly(entry)}`),
      );
    }
    case "cycles":
      return toAnswer(ImportCycleSchema.array(), findImportCycles(db, options), (found) =>
        list(found, ({ files }) => files.join("  ")),
      );
    case "impact": {
      const { path } = resolveInRepo(root, options.path);
      const impacted = getImpactRadius(db, path, options.depth, options);
      return toAnswer(ImpactedFileSchema.array(), impacted, (found) =>
        list(found, (file) => `${file.depth}  ${file.path}`),
      );
    }
    case "export": {
      const { path } = resolveInRepo(root, options.path);
      return toAnswer(
        ExportResolutionSchema,
        resolveExportChain(db, path, options.name),
        describeExport,
      );
    }
    case "cite": {
      const result = validateCitation(db, options.citation);
      const described = toAnswer(CitationResultSchema, result, (checked) =>
        checked.valid
          ? `valid: ${checked.path}:${checked.startLine}-${checked.endLine}`
          : `not valid: ${checked.reason} (${checked.code})`,
      );
      return { ...described, exitCode: result.valid ? 0 : 1 };
    }
  }
}

function toAnswer<T>(
  schema: { parse(value: unknown): T },
  value: T,
  describe: (value: T) => string,
): Answer {
  return {
    write: (asJson) => (asJson ? writeJson(schema, value) : writeText(describe(value))),
  };
}

function list<T>(items: readonly T[], describe: (item: T) => string): string {
  return items.length === 0 ? "Nothing found" : items.map(describe).join("\n");
}

function typeOnly({ isTypeOnly }: { isTypeOnly: boolean }): string {
  return isTypeOnly ? "  (type only)" : "";
}

function describeStatus(status: IndexStatus): string {
  const { vectors, embeddingSpace: space } = status;
  const lines = [
    `Files: ${status.files}, symbols: ${status.symbols}, imports: ${status.imports}, exports: ${status.exports}`,
    `Chunks: ${status.chunks}, not embedded: ${status.pendingChunks}`,
    vectors.vectorMode === "available"
      ? `Vectors: ${space ? `${space.model} (${space.dtype}, ${space.dimensions})` : "none yet"}`
      : `Vectors: not available: ${vectors.reason}`,
    `Schema version: ${status.schemaVersion}`,
  ];
  for (const { path, message } of status.parseErrors) lines.push(`Not parsed: ${path}: ${message}`);
  for (const path of status.brokenConfigs) lines.push(`Could not be loaded: ${path}`);
  return lines.join("\n");
}

function describeExport(result: ExportResolution): string {
  if (result.status === "not-found") return "Not found";
  if (result.status === "ambiguous") {
    return ["Ambiguous:", ...result.candidates.map((c) => `  ${c.path}#${c.exportName}`)].join(
      "\n",
    );
  }
  const steps = result.steps.map(({ path, line, exportName }) => `${path}:${line}  ${exportName}`);
  if (result.status === "external") return [...steps, `package ${result.specifier}`].join("\n");
  const { target, symbol } = result;
  const declaration = symbol
    ? `${symbol.path}:${symbol.startLine}-${symbol.endLine}  ${symbol.signature}`
    : `${target.path}#${target.exportName}`;
  return [...steps, `-> ${declaration}`].join("\n");
}
