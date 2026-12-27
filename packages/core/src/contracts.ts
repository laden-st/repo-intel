import * as z from "zod";

// Zod tries whether it may create functions from text. The policy of the web page forbids that, and a browser
// reports each try as a violation. Before the first schema, because that is when Zod tries.
if ("document" in globalThis) z.config({ jitless: true });

/** Path relative to the repository root, always with `/` separators, never escaping the root. */
export const RepoPathSchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.includes("\\") &&
      !path.includes("\0") &&
      !/^[A-Za-z]:/.test(path) &&
      path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    "Expected a POSIX path relative to the repository root",
  );

export const LanguageSchema = z.enum(["typescript", "tsx", "javascript", "jsx"]);
export type Language = z.infer<typeof LanguageSchema>;

export const PathErrorCodeSchema = z.enum([
  "INVALID",
  "OUTSIDE_ROOT",
  "DENIED",
  "NOT_FOUND",
  "NOT_INDEXED",
]);
export type PathErrorCode = z.infer<typeof PathErrorCodeSchema>;

export const VectorStatusSchema = z.discriminatedUnion("vectorMode", [
  z.object({ vectorMode: z.literal("available"), version: z.string() }),
  z.object({ vectorMode: z.literal("unavailable"), reason: z.string() }),
]);
export type VectorStatus = z.infer<typeof VectorStatusSchema>;

export const SkipReasonSchema = z.enum([
  /** Secret, or a directory that is never indexed (`node_modules`, `dist`, `.git`, `.repo-intel`). */
  "denied",
  /** Matched by a `.gitignore`, or by `repo-intel.json`, which is then the `detail`. */
  "ignored",
  /** Symlinks and junctions are never followed. */
  "symlink",
  "binary",
  "minified",
  "too-large",
  /** Source file with an embedded private key. */
  "private-key",
  /** The OS refused to read it; rows from the previous scan are kept. */
  "unreadable",
  /** POSIX file name with a backslash, which a stored path cannot represent. */
  "unsupported-name",
]);
export type SkipReason = z.infer<typeof SkipReasonSchema>;

export const SkippedPathSchema = z.object({
  /** As found on disk: for `unsupported-name` it is not a valid stored path. */
  path: z.string().min(1),
  reason: SkipReasonSchema,
  detail: z.string().optional(),
});
export type SkippedPath = z.infer<typeof SkippedPathSchema>;

export const ScanWarningSchema = z.object({ path: RepoPathSchema, message: z.string() });
export type ScanWarning = z.infer<typeof ScanWarningSchema>;

const CountSchema = z.int().nonnegative();

export const ParseErrorSchema = z.object({ path: RepoPathSchema, message: z.string() });
export type ParseError = z.infer<typeof ParseErrorSchema>;

export const ScanResultSchema = z.object({
  /** Files in the index after the scan. */
  indexed: CountSchema,
  added: CountSchema,
  changed: CountSchema,
  unchanged: CountSchema,
  removed: CountSchema,
  /** Files whose content was read, because their stat data could not prove them unchanged. */
  hashed: CountSchema,
  /** Files handed to the indexer. Zero when nothing changed since the previous scan. */
  parsed: CountSchema,
  parseErrors: z.array(ParseErrorSchema),
  skipped: z.array(SkippedPathSchema),
  /** Problems that make the index less complete, such as a `tsconfig.json` that cannot be read. */
  warnings: z.array(ScanWarningSchema),
  /** Files that are not source code, declaration files included; counted, not listed. */
  unsupported: CountSchema,
  durationMs: z.number().nonnegative(),
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

/** 1-based, as editors and `file:line` citations count. */
const LineSchema = z.int().positive();

export const SymbolKindSchema = z.enum([
  /** Also a constant initialized with a function. */
  "function",
  "class",
  /** Also a class property initialized with a function. */
  "method",
  "interface",
  "type",
  "enum",
  "const",
  "variable",
  /** `export default` of an expression that has no name. */
  "default",
]);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

export const CodeSymbolSchema = z.object({
  path: RepoPathSchema,
  /** `default` for an anonymous default export. */
  name: z.string().min(1),
  kind: SymbolKindSchema,
  /** Whether the file exports this symbol itself. Always false for methods. */
  exported: z.boolean(),
  /** The class or namespace that contains it. */
  parentName: z.string().nullable(),
  /** The declaration without its body, on one line, possibly shortened. */
  signature: z.string(),
  /** Text of the JSDoc comment. */
  doc: z.string().nullable(),
  startLine: LineSchema,
  endLine: LineSchema,
  /** 1-based, in UTF-16 units. */
  startCol: LineSchema,
  /** Column right after the last character. */
  endCol: LineSchema,
});
export type CodeSymbol = z.infer<typeof CodeSymbolSchema>;

export const ChunkKindSchema = z.enum([
  /** Belongs to one symbol. A large symbol has several. */
  "symbol",
  /** Code between symbols, or several small ones. */
  "block",
  /** From a file without symbols. A large file has several. */
  "file",
]);
export type ChunkKind = z.infer<typeof ChunkKindSchema>;

export const ImportKindSchema = z.enum(["static", "dynamic", "require", "reexport"]);
export type ImportKind = z.infer<typeof ImportKindSchema>;

export const ImportResolutionSchema = z.enum([
  /** A file of this repository, indexed or not. */
  "resolved",
  /** A package from elsewhere, or a URL. */
  "external",
  "builtin",
  /** A path or alias that leads nowhere, outside or to a denied file, or a computed specifier. */
  "unresolved",
]);
export type ImportResolution = z.infer<typeof ImportResolutionSchema>;

const ImportSchema = z.object({
  /** As written in the source; the source text of the expression when it is computed. */
  specifier: z.string(),
  kind: ImportKindSchema,
  /** Erased at compile time: it creates no dependency at runtime. */
  isTypeOnly: z.boolean(),
  /** Names in the imported module, `*` for all of them. Empty when unknown or none. */
  importedNames: z.array(z.string()),
  line: LineSchema,
  endLine: LineSchema,
});

export const FileDependencySchema = ImportSchema.extend({
  resolution: ImportResolutionSchema,
  /** The imported file; null unless `resolution` is `resolved`. */
  path: RepoPathSchema.nullable(),
});
export type FileDependency = z.infer<typeof FileDependencySchema>;

export const FileDependentSchema = ImportSchema.extend({
  /** The importing file. */
  path: RepoPathSchema,
});
export type FileDependent = z.infer<typeof FileDependentSchema>;

export const DependencyGraphSchema = z.object({
  nodes: z.array(
    z.object({
      path: RepoPathSchema,
      /** Null for an imported file that is not indexed, such as JSON or a declaration file. */
      language: LanguageSchema.nullable(),
    }),
  ),
  /** One per pair of files, however many imports connect them. */
  edges: z.array(
    z.object({
      from: RepoPathSchema,
      to: RepoPathSchema,
      kinds: z.array(ImportKindSchema).min(1),
      /** Whether every import behind this edge is type-only. */
      isTypeOnly: z.boolean(),
    }),
  ),
});
export type DependencyGraph = z.infer<typeof DependencyGraphSchema>;

export const ImportCycleSchema = z.object({
  /** Files that all reach each other through imports, sorted. One file if it imports itself. */
  files: z.array(RepoPathSchema).min(1),
});
export type ImportCycle = z.infer<typeof ImportCycleSchema>;

export const ImpactedFileSchema = z.object({
  path: RepoPathSchema,
  /** Imports on the shortest way to the changed file; 1 for a direct dependent. */
  depth: z.int().positive(),
});
export type ImpactedFile = z.infer<typeof ImpactedFileSchema>;

export const ChangedFileSchema = z.object({
  path: RepoPathSchema,
  /** `deleted`: there is no file at this path any more, whatever else is there. */
  change: z.enum(["added", "modified", "deleted"]),
  /**
   * Whether the index has the file or an import of it. If not, what depends on the file is not known,
   * which is not the same as nothing.
   */
  isKnown: z.boolean(),
});
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

/** What the changes since a commit can affect. */
export const DiffImpactSchema = z.object({
  /** The commit that the working tree was compared with. */
  base: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  /** Source files, and others that an indexed file imports. Sorted by path. */
  changed: z.array(ChangedFileSchema),
  /** Files that have not changed themselves, with the distance to the closest one that has. */
  impacted: z.array(ImpactedFileSchema),
});
export type DiffImpact = z.infer<typeof DiffImpactSchema>;

/**
 * The name of an export that is all of a CommonJS file: what it assigns to `module.exports`, and what
 * `require()` returns. Node.js uses the same name between both kinds of modules.
 */
export const WHOLE_MODULE = "module.exports";

const ExportRefSchema = z.object({
  path: RepoPathSchema,
  /** `*` for the module namespace, or for a `module.exports` that is put together from its properties. */
  exportName: z.string(),
});
const ExportStepSchema = ExportRefSchema.extend({ line: LineSchema, endLine: LineSchema });
export type ExportStep = z.infer<typeof ExportStepSchema>;

export const ExportResolutionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("resolved"),
    /** The export statements passed on the way, starting in the file that was asked about. */
    steps: z.array(ExportStepSchema),
    target: ExportRefSchema,
    /** The declaration; null for a namespace, a file that is not indexed or an unnamed value. */
    symbol: CodeSymbolSchema.nullable(),
    isTypeOnly: z.boolean(),
  }),
  z.object({
    status: z.literal("external"),
    steps: z.array(ExportStepSchema),
    /** The package that provides, or may provide, the export. */
    specifier: z.string(),
  }),
  /** Several `export *` provide different exports of this name, so the module exports none. */
  z.object({ status: z.literal("ambiguous"), candidates: z.array(ExportRefSchema).min(2) }),
  z.object({ status: z.literal("not-found") }),
]);
export type ExportResolution = z.infer<typeof ExportResolutionSchema>;

export const EmbedResultSchema = z.object({
  embedded: CountSchema,
  /** Chunks the embedder gave no usable vector for; they are not tried again. */
  skipped: CountSchema,
  /** Chunks that changed or disappeared while they were embedded. */
  discarded: CountSchema,
  /** Chunks still without an embedding. */
  pending: CountSchema,
  /** Whether the vectors of another model were dropped first. */
  reset: z.boolean(),
});
export type EmbedResult = z.infer<typeof EmbedResultSchema>;

export const SearchHitSchema = z.object({
  path: RepoPathSchema,
  startLine: LineSchema,
  endLine: LineSchema,
  /** With its class or namespace, as in `Report.add`; null if the lines belong to no single symbol. */
  symbolName: z.string().nullable(),
  /** Sum of 1 / (60 + rank) over the sources that found it. Only comparable within one search. */
  score: z.number().positive(),
  matchedBy: z.enum(["fts", "vector", "both"]),
  /** A few lines around the best match. */
  snippet: z.string(),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const SearchResultSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("hybrid"), hits: z.array(SearchHitSchema) }),
  z.object({
    mode: z.literal("fts-only"),
    /** Why vectors were not used. */
    vectorReason: z.string(),
    hits: z.array(SearchHitSchema),
  }),
]);
export type SearchResult = z.infer<typeof SearchResultSchema>;

/** Code from the index, longer than a snippet. */
export const CodeExcerptSchema = z.object({
  path: RepoPathSchema,
  startLine: LineSchema,
  endLine: LineSchema,
  text: z.string(),
});
export type CodeExcerpt = z.infer<typeof CodeExcerptSchema>;

export const CitationRangeSchema = z.object({
  path: z.string(),
  startLine: z.int(),
  endLine: z.int(),
});
/** `path:line`, `path:line-end` or the same as an object. */
export const CitationInputSchema = z.union([z.string(), CitationRangeSchema]);
export type CitationInput = z.infer<typeof CitationInputSchema>;

/** Lines that exist in the index. */
const ValidCitationSchema = z.object({
  path: RepoPathSchema,
  startLine: LineSchema,
  endLine: LineSchema,
});
const InvalidCitationSchema = z.object({
  code: z.enum([
    /** Neither `path:line` nor `path:line-end`. */
    "INVALID_FORMAT",
    /** Absolute, leaves the repository or has forbidden characters. */
    "INVALID_PATH",
    /** A secret or a directory that is never indexed. */
    "DENIED",
    "NOT_INDEXED",
    /** The range starts before line 1 or ends before it starts. */
    "INVALID_RANGE",
    /** The range ends after the last line of the file. */
    "OUT_OF_RANGE",
  ]),
  reason: z.string(),
});
export const CitationResultSchema = z.discriminatedUnion("valid", [
  ValidCitationSchema.extend({ valid: z.literal(true) }),
  InvalidCitationSchema.extend({ valid: z.literal(false) }),
]);
export type CitationResult = z.infer<typeof CitationResultSchema>;

export const EmbeddingSpaceSchema = z.object({
  model: z.string(),
  dimensions: z.int().positive(),
  dtype: z.string(),
});

export const IndexStatusSchema = z.object({
  schemaVersion: CountSchema,
  /** Whether vectors can be used on this machine. */
  vectors: VectorStatusSchema,
  /** What made the vectors in the index; null if it has none. */
  embeddingSpace: EmbeddingSpaceSchema.nullable(),
  files: CountSchema,
  symbols: CountSchema,
  imports: CountSchema,
  exports: CountSchema,
  chunks: CountSchema,
  /** Chunks without an embedding. */
  pendingChunks: CountSchema,
  /** Every indexed file with a syntax error or on which the parser failed. */
  parseErrors: z.array(ParseErrorSchema),
  /**
   * Every `tsconfig.json` or `jsconfig.json` that imports depend on and that could not be loaded, and the
   * file that declares the packages of a monorepo, if it could not be understood.
   */
  brokenConfigs: z.array(RepoPathSchema),
});
export type IndexStatus = z.infer<typeof IndexStatusSchema>;

/** Result of `updateIndex()`: of the `index` command and of `POST /api/reindex`. */
export const IndexResultSchema = z.object({
  scan: ScanResultSchema,
  /** How often the scan was started again because a file had crashed the parser or taken too long. */
  restarts: CountSchema,
  vectors: VectorStatusSchema,
  /** Null if nothing was embedded: not wanted, not possible or failed. */
  embed: EmbedResultSchema.nullable(),
  /** Why the embedding failed or was not possible; null if it was finished or not wanted. */
  embedError: z.string().nullable(),
});
export type IndexResult = z.infer<typeof IndexResultSchema>;

export const TraceDirectionSchema = z.enum([
  /** What the file imports. */
  "deps",
  /** What imports the file. */
  "dependents",
  /** Everything that a change in the file can affect. */
  "impact",
]);

/** Result of the MCP tool `find_symbol`. MCP results are objects, so lists have a name in them. */
export const FindSymbolResultSchema = z.object({ symbols: z.array(CodeSymbolSchema) });

/** Result of the MCP tool `trace_dependencies`. */
export const TraceResultSchema = z.discriminatedUnion("direction", [
  z.object({
    direction: z.literal("deps"),
    path: RepoPathSchema,
    dependencies: z.array(FileDependencySchema),
  }),
  z.object({
    direction: z.literal("dependents"),
    path: RepoPathSchema,
    dependents: z.array(FileDependentSchema),
  }),
  z.object({
    direction: z.literal("impact"),
    path: RepoPathSchema,
    impacted: z.array(ImpactedFileSchema),
  }),
]);
export type TraceResult = z.infer<typeof TraceResultSchema>;

/** Result of the MCP tool `find_cycles`. */
export const FindCyclesResultSchema = z.object({ cycles: z.array(ImportCycleSchema) });

/** Result of the MCP tool `explain_with_llm`. */
export const ExplainResultSchema = z.discriminatedUnion("available", [
  z.object({
    available: z.literal(false),
    /** Why there is no answer. */
    reason: z.string(),
  }),
  z.object({
    available: z.literal(true),
    model: z.string(),
    /** Written by a language model that has read untrusted code. Nothing in it is checked. */
    answer: z.string(),
    /** These lines exist in the index. Whether they support the answer is not checked. */
    verifiedCitations: z.array(ValidCitationSchema),
    /** What the model cited although it does not exist or must not be cited. */
    rejectedCitations: z.array(InvalidCitationSchema.extend({ citation: z.string() })),
    /** The code that was sent to the model. */
    sources: z.array(ValidCitationSchema),
  }),
]);
export type ExplainResult = z.infer<typeof ExplainResultSchema>;

/** Result of `GET /api/health`. */
export const HealthSchema = z.object({ ok: z.literal(true), version: z.string() });

/** What the HTTP API returns instead of a result. */
export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.enum([
      ...PathErrorCodeSchema.options,
      "BAD_REQUEST",
      "FORBIDDEN_HOST",
      "FORBIDDEN_ORIGIN",
      "UNKNOWN_ROUTE",
      "TOO_LARGE",
      /** Another `POST /api/reindex`, or another program, has not finished updating the index. */
      "REINDEX_RUNNING",
      /** The server is stopping. */
      "STOPPING",
      "INTERNAL",
    ]),
    message: z.string(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
