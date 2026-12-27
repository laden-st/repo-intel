import {
  ExportResolutionSchema,
  WHOLE_MODULE,
  type CodeSymbol,
  type ExportResolution,
  type ExportStep,
} from "../contracts.ts";
import type { Database } from "../db/sqlite.ts";
import { PathError } from "../fs/paths.ts";
import { toCodeSymbol } from "./symbols.ts";

/** A name to look up in a file, and how the search got there. */
interface Visit {
  path: string;
  exportName: string;
  steps: ExportStep[];
  isTypeOnly: boolean;
}

interface Definition extends Visit {
  symbol: CodeSymbol | null;
}

/**
 * Follows an export through any number of re-exports to the file that defines it, as the module
 * system does: a named export wins over `export *`, and `export *` never passes on `default`. As in
 * Node.js, `default` of a CommonJS file is its `module.exports`, and `require()` of an ES module gives its
 * namespace. But `exports.default` comes first, as compilers and bundlers have it.
 */
export function resolveExportChain(
  db: Database,
  path: string,
  exportName: string,
): ExportResolution {
  const queries = prepareQueries(db);
  if (!queries.isIndexed(path)) throw new PathError("NOT_INDEXED", path);

  const definitions = new Map<string, Definition>();
  /** Reached through a named re-export, so the package does provide the name. */
  let external: { specifier: string; steps: ExportStep[] } | undefined;
  /** Reached through `export *`: the package may provide the name. */
  let possibleExternal: typeof external;

  // Depth first, in source order. Each name is looked up once per file, so cycles end.
  const visited = new Set<string>();
  const pending: Visit[] = [{ path, exportName, steps: [], isTypeOnly: false }];
  for (let visit = pending.pop(); visit; visit = pending.pop()) {
    const key = `${visit.path}\0${visit.exportName}`;
    if (visited.has(key)) continue;
    visited.add(key);

    if (!queries.isIndexed(visit.path) || visit.exportName === "*") {
      definitions.set(key, { ...visit, symbol: null });
      continue;
    }

    const isDefault = visit.exportName === "default";
    const named =
      queries.namedExport(visit.path, visit.exportName) ??
      (isDefault ? queries.namedExport(visit.path, WHOLE_MODULE) : undefined);
    if (!named && visit.exportName === WHOLE_MODULE) {
      definitions.set(key, { ...visit, exportName: "*", symbol: null });
      continue;
    }
    const candidates = named ? [named] : [];
    if (!named && !isDefault) candidates.push(...queries.starExports(visit.path));

    const next: Visit[] = [];
    for (const { line, endLine, localName, sourceSpecifier, ...entry } of candidates) {
      const step = { path: visit.path, exportName: entry.exportName, line, endLine };
      const steps = [...visit.steps, step];
      const isTypeOnly = visit.isTypeOnly || entry.isTypeOnly;
      if (sourceSpecifier === null) {
        // Of the values without a name, only these are listed as `default`.
        const isListed = entry.exportName === "default" || entry.exportName === WHOLE_MODULE;
        const symbolName = localName ?? (isListed ? "default" : undefined);
        // An ES module has each name once. In CommonJS, the value can be another than that of the name.
        const isCommonJs = queries.namedExport(visit.path, WHOLE_MODULE) !== undefined;
        const place = isCommonJs ? { line, endLine } : undefined;
        const symbol =
          symbolName === undefined
            ? null
            : queries.symbol(visit.path, symbolName, entry.isTypeOnly, place);
        // The namespace of the file itself is not one of its exports.
        const name = localName === "*" ? "*" : visit.exportName;
        definitions.set(key, { ...visit, exportName: name, steps, isTypeOnly, symbol });
        continue;
      }

      const target = queries.importTarget(visit.path, sourceSpecifier);
      if (target?.path) {
        // Nothing is known about the names in a file that is not indexed.
        if (entry.isStar && !queries.isIndexed(target.path)) continue;
        const nextName = entry.isStar ? visit.exportName : (localName ?? "default");
        next.push({ path: target.path, exportName: nextName, steps, isTypeOnly });
      } else if (target?.resolution !== "unresolved") {
        if (entry.isStar) possibleExternal ??= { specifier: sourceSpecifier, steps };
        else external ??= { specifier: sourceSpecifier, steps };
      }
    }
    pending.push(...next.toReversed());
  }

  return ExportResolutionSchema.parse(conclude());

  function conclude(): ExportResolution {
    // Types do not exist at runtime, so a type cannot make a value of the same name ambiguous.
    const found = [...definitions.values()];
    const values = found.filter(({ isTypeOnly }) => !isTypeOnly);
    const [definition, ...others] = values.length > 0 ? values : found;
    if (definition && others.length > 0) {
      return { status: "ambiguous", candidates: [definition, ...others].map(toReference) };
    }
    if (definition) {
      const { steps, symbol, isTypeOnly } = definition;
      return { status: "resolved", steps, target: toReference(definition), symbol, isTypeOnly };
    }
    const origin = external ?? possibleExternal;
    return origin ? { status: "external", ...origin } : { status: "not-found" };
  }
}

function toReference({ path, exportName }: Visit): { path: string; exportName: string } {
  return { path, exportName };
}

interface ExportRow {
  exportName: string;
  localName: string | null;
  sourceSpecifier: string | null;
  isTypeOnly: boolean;
  isStar: boolean;
  line: number;
  endLine: number;
}

function toExportRow(row: Record<string, unknown>): ExportRow {
  return {
    exportName: String(row["export_name"]),
    localName: row["local_name"] === null ? null : String(row["local_name"]),
    sourceSpecifier: row["source_specifier"] === null ? null : String(row["source_specifier"]),
    isTypeOnly: row["is_type_only"] === 1,
    isStar: row["is_star"] === 1,
    line: Number(row["line"]),
    endLine: Number(row["end_line"]),
  };
}

function prepareQueries(db: Database) {
  const selectFile = db.prepare("SELECT 1 FROM files WHERE path = ?");
  // A name can be exported both as a value and as a type; the value is the one to follow.
  const selectExports = db.prepare(
    `SELECT exports.*
     FROM exports JOIN files ON files.id = file_id
     WHERE path = ? AND export_name = ? AND is_star = ?
     ORDER BY is_type_only, exports.id`,
  );
  const selectTargets = db.prepare(
    `SELECT specifier, resolution, resolved_path
     FROM imports JOIN files ON files.id = file_id
     WHERE path = ? AND is_computed = 0
     ORDER BY kind = 'require', imports.id`,
  );
  /** All of a file at once: it can have thousands of `export *`. */
  const targets = new Map<string, Map<string, { resolution: string; path: string | null }>>();
  const selectSymbol = db.prepare(
    `SELECT symbols.*, path
     FROM symbols JOIN files ON files.id = file_id
     WHERE path = ? AND name = ? AND parent_name IS NULL
     ORDER BY (kind IN ('interface', 'type')) = ? DESC,
              (start_line = ? AND end_line = ?) DESC, symbols.id
     LIMIT 1`,
  );

  return {
    isIndexed: (path: string): boolean => selectFile.get(path) !== undefined,
    namedExport(path: string, name: string): ExportRow | undefined {
      const row = selectExports.get(path, name, 0);
      return row && toExportRow(row);
    },
    starExports: (path: string): ExportRow[] => selectExports.all(path, "*", 1).map(toExportRow),
    importTarget(
      path: string,
      specifier: string,
    ): { resolution: string; path: string | null } | undefined {
      let known = targets.get(path);
      if (!known) {
        known = new Map();
        for (const row of selectTargets.all(path)) {
          const name = String(row["specifier"]);
          const target = row["resolved_path"];
          if (known.has(name)) continue;
          known.set(name, {
            resolution: String(row["resolution"]),
            path: target === null ? null : String(target),
          });
        }
        targets.set(path, known);
      }
      return known.get(specifier);
    },
    /** Of several with this name, the one in this place is meant, or else the first. */
    symbol(
      path: string,
      name: string,
      isTypeOnly: boolean,
      place = { line: 0, endLine: 0 },
    ): CodeSymbol | null {
      const row = selectSymbol.get(path, name, Number(isTypeOnly), place.line, place.endLine);
      return row ? toCodeSymbol(row) : null;
    },
  };
}
