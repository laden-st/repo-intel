# repo-intel

Local, offline-first index of a TypeScript/JavaScript repository, meant to answer questions about
its code from a CLI, an MCP server and a web UI.

**Status:** the `repo-intel` command line scans a repository, answers questions about its imports, exports
and symbols, and searches the code by text and, if wanted, by meaning. It is built on `@repo-intel/core`. The
MCP server and the web UI do not exist yet.

## Setup

Needs Node.js 26.15.1 or newer and pnpm 11. Earlier 26.x versions have a critical vulnerability in
`JSON.parse()` (CVE-2026-143945), and `pnpm install` refuses them.

```sh
node -v          # must print v26.15.1 or newer; with nvm: nvm use 26.15.1
pnpm install
```

There is no build step: Node runs the `.ts` files directly.

| Command          | What it does                                                             |
| ---------------- | ------------------------------------------------------------------------ |
| `pnpm typecheck` | Type-checks every package and the fixture with `tsc`                     |
| `pnpm lint`      | `oxlint`, then `oxfmt --check`                                           |
| `pnpm format`    | Formats in place with `oxfmt`                                            |
| `pnpm test`      | Runs `node --test` in every package; temporary files go to the OS tmpdir |

The tests never use the network. One test runs the real embedding model and is skipped unless asked for; it
downloads about 23 MB on first use, to `~/.cache/repo-intel/models` or to `REPO_INTEL_MODEL_CACHE`:

```sh
REPO_INTEL_REAL_EMBEDDINGS=1 pnpm test                  # PowerShell: $env:REPO_INTEL_REAL_EMBEDDINGS = "1"
```

## Command line

```sh
node packages/cli/src/index.ts index --repo <path>              # scan, then embed what is new
node packages/cli/src/index.ts search "user name" --repo <path>
```

From the root of this repository, `pnpm --silent repo-intel <command>` is the same. With
`pnpm --filter @repo-intel/cli start <command>`, relative paths start at `packages/cli`, so give `--repo` as an
absolute path.

| Command                            | What it does                                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `index`                            | Brings the index up to date. `--no-vectors` leaves out the embeddings and does not load the model; `--batch-size <n>` |
| `status`                           | What the index holds, files that could not be parsed, `tsconfig.json` files that could not be loaded                  |
| `search <query>`                   | `--limit <n>`, `--path <prefix>`, `--lang <language>`, `--fts-only` (or `--no-vectors`)                               |
| `symbol <query>`                   | Symbols by name or the start of a name. `--limit <n>`                                                                 |
| `deps <path>`, `dependents <path>` | What a file imports, and what imports it. `--no-type-only`                                                            |
| `cycles`                           | Files that import each other. `--include-type-only`                                                                   |
| `impact <path>`                    | Every file that a change can affect. `--depth <n>`, `--no-type-only`                                                  |
| `export <path> <name>`             | The declaration behind an export                                                                                      |
| `cite <citation>`                  | Checks `src/a.ts:10-20`                                                                                               |

Every command takes `--repo <path>` (default: the current directory), `--db <path>`, `--json` and `--help`. A
`<path>` is relative to the repository, and one that leads out of it or to a secret is refused. An argument that
starts with `-` goes last, after `--`: `search --limit 5 -- --repo`.

- **The index** is `<repo>/.repo-intel/index.db`, with a `.gitignore` next to it. It holds the source code of the
  repository. Only `index` creates or changes it; the other commands fail if it is missing.
- **The model** is about 23 MB. `index` downloads it from huggingface.co on first use, unless `--no-vectors` or
  `--offline` is given, and keeps it in `~/.cache/repo-intel/models` or `--cache-dir`. `search` needs it only if the
  index has embeddings. If it cannot be had, the index is complete all the same, and the reason is in `stderr` and in
  `embedError`. With `--no-vectors`, no command uses the network.
- **Output:** `stdout` holds the result alone, with `--json` as one document that matches a schema in
  `contracts.ts`. Progress and errors go to `stderr`; after an error, `stdout` is empty.
- **Exit codes:** 0 done, also if files could not be parsed or embedded; 1 failed, or the citation is not valid;
  2 wrong usage; 130 interrupted. After Ctrl+C, what was finished is kept, and the next `index` goes on from there.
- **Files that crash the parser** cost one restart of the scan. They are listed as `Parser crashed` and left alone
  until they change. After 50 of them in one run, `index` stops with 1; run it again to go on.

## Repository map

| Path                                      | Contents                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `packages/cli/src/index.ts`               | Entry point of the `repo-intel` command                                                   |
| `packages/cli/src/run.ts`                 | Runs a command; exit codes                                                                |
| `packages/cli/src/args.ts`                | Commands, options and help, read with `parseArgs`                                         |
| `packages/cli/src/commands/`              | `index`, `search`, and the commands that only read (`query.ts`)                           |
| `packages/cli/src/interrupt.ts`           | Turns Ctrl+C into an abort                                                                |
| `packages/cli/src/scan/`                  | Scans in a child process and goes on after a crash of the parser                          |
| `packages/cli/src/location.ts`            | Where the index is, and opening it                                                        |
| `packages/cli/src/output.ts`              | JSON and text output without control characters                                           |
| `packages/cli/test/`                      | Tests that run the command as a process, without network                                  |
| `packages/core/src/index.ts`              | Public API of `@repo-intel/core`                                                          |
| `packages/core/src/contracts.ts`          | Zod schemas and types of every public output                                              |
| `packages/core/src/db/open.ts`            | `openDatabase()`: pragmas, `sqlite-vec`, migrations                                       |
| `packages/core/src/db/sqlite.ts`          | The only import of `node:sqlite`                                                          |
| `packages/core/src/db/migrations.ts`      | Schema, versioned with `PRAGMA user_version`                                              |
| `packages/core/src/db/files.ts`           | Queries on the `files` table                                                              |
| `packages/core/src/db/code.ts`            | Writes `symbols`, `imports` and `exports`                                                 |
| `packages/core/src/db/chunks.ts`          | Writes `chunks` and `chunks_fts`; pending and finished embeddings                         |
| `packages/core/src/db/state.ts`           | Reads and writes `index_state`                                                            |
| `packages/core/src/db/status.ts`          | `getIndexStatus()`                                                                        |
| `packages/core/src/db/limits.ts`          | `assertLimit()`: checks a limit before SQLite gets it                                     |
| `packages/core/src/db/transaction.ts`     | `withTransaction()`, and batches of small units of work                                   |
| `packages/core/src/db/vector.ts`          | Loads `sqlite-vec`; creates, resets and cleans up `chunks_vec`                            |
| `packages/core/src/fs/paths.ts`           | `openRepoRoot()`, `resolveInRepo()`: confinement of every path input                      |
| `packages/core/src/fs/policy.ts`          | What is never indexed: names, binary, minified, private keys, size; languages             |
| `packages/core/src/fs/walk.ts`            | Directory walk with nested `.gitignore` support                                           |
| `packages/core/src/fs/scan.ts`            | `scanRepo()`: finds what changed and hands it to the indexer; `recordUnparsable()`        |
| `packages/core/src/ast/indexer.ts`        | `createCoreIndexer()`, `INDEXER_VERSION`, repeated import resolution                      |
| `packages/core/src/ast/parse.ts`          | `parseFile()`: runs `oxc-parser` on one file                                              |
| `packages/core/src/ast/symbols.ts`        | Declarations with their range, signature and JSDoc                                        |
| `packages/core/src/ast/modules.ts`        | Imports and exports in every syntactic form                                               |
| `packages/core/src/ast/lines.ts`          | Converts offsets into lines and columns                                                   |
| `packages/core/src/ast/resolve.ts`        | Import specifier → repository path, confined to the root                                  |
| `packages/core/src/graph/dependencies.ts` | Dependencies, dependents, graph, impact radius                                            |
| `packages/core/src/graph/cycles.ts`       | `findImportCycles()`                                                                      |
| `packages/core/src/graph/exports.ts`      | `resolveExportChain()`: from a barrel to the declaration                                  |
| `packages/core/src/graph/symbols.ts`      | `findSymbols()`: by name or prefix                                                        |
| `packages/core/src/search/chunk.ts`       | `chunkFile()`: cuts a file into pieces for search                                         |
| `packages/core/src/search/terms.ts`       | Splits identifiers; turns any query into a safe FTS5 expression                           |
| `packages/core/src/search/embedder.ts`    | `Embedder`, and `createTransformersEmbedder()` for the real model                         |
| `packages/core/src/search/embed.ts`       | `embedPendingChunks()`                                                                    |
| `packages/core/src/search/search.ts`      | `searchCode()`, `searchCodeHybrid()`                                                      |
| `packages/core/src/search/citation.ts`    | `validateCitation()`                                                                      |
| `packages/core/test/`                     | Tests; `helpers.ts` copies the fixture to a temporary directory                           |
| `fixtures/sample-ts-repo/`                | Small project full of traps, described in its [README](fixtures/sample-ts-repo/README.md) |
| `docs/DECISIONS.md`                       | Architecture decision records                                                             |

## Using the core

```ts
import {
  createCoreIndexer,
  openDatabase,
  openRepoRoot,
  resolveExportChain,
  resolveInRepo,
  scanRepo,
} from "@repo-intel/core";

const { db, vectors } = openDatabase("index.db"); // vectors.vectorMode: "available" | "unavailable"
const root = openRepoRoot(".");
const indexer = createCoreIndexer(db, root); // can be reused for every scan
const result = scanRepo({ db, root, indexer });
const { path } = resolveInRepo(root, "src\\index.ts"); // "src/index.ts"
resolveExportChain(db, path, "add"); // target: { path: "src/utils/math.ts", exportName: "add" }
```

`openDatabase(path, { readOnly: true })` opens an existing index without changing it. A program that scans code it
does not trust has to call `scanRepo()` in a process of its own, as the command line does: a deeply nested file
ends the process. `recordUnparsable()` then marks the file, so that the next scan leaves it out.

### Incremental scan

For each source file, in order, until one step settles it:

1. Size, mtime and ctime match the previous scan, and both times are at least 2 s older than the moment
   the file was read: unchanged, not opened.
2. The SHA-256 of the content matches: unchanged, only the stored stat data is updated.
3. The file goes to `indexer.index()`, and its row in `files` changes atomically with what the indexer
   stores.

`result.hashed` counts files that reached step 2 and `result.parsed` those that reached step 3.
Changing `indexer.version` sends every file to step 3. A syntax error is stored with the file and not
retried until the content changes. An exception from the indexer aborts the scan; files finished
before it stay indexed. Files that no longer exist, or may no longer be indexed, are removed. Files
the OS refuses to read keep their previous rows. Writes are committed about every 250 ms, so other
connections see a scan in progress.

When any file was added, removed or renamed, or a JSON file such as `tsconfig.json` changed, the imports
of all other files are resolved again from the database, without parsing. A `tsconfig.json` that cannot be
loaded is reported in `result.warnings`, provided that a file with imports depends on it. Its directory
then has no path aliases; those of a directory above do not apply.

### What is never indexed

- **Denied by name**, in any letter case and at any depth: `.env*`, key and certificate files
  (`*.pem`, `*.key`, `id_rsa*`, …), credential files (`.npmrc`, `.netrc`, …), `node_modules`, `dist`,
  `.git`, `.repo-intel`. No setting turns this off, and `resolveInRepo()` rejects these paths too.
- **Matched by a `.gitignore`** inside the repository.
- **Symlinks and junctions.** They are never followed.
- **Declaration files:** `*.d.ts`, `*.d.mts`, `*.d.cts`.
- **By content:** binary files, files with an average line longer than 300 characters, files with an
  embedded private key (plain or encrypted PEM, or PGP), files over 2 MiB.

A directory whose `.gitignore` is over 1 MiB or cannot be read is skipped as a whole; for the root, the
scan fails. Everything skipped is listed in `result.skipped` with a reason. Declaration files and files
with an extension other than `.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs` or `.jsx` are only
counted, in `result.unsupported`.

### What is stored

| Table         | One row per                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `files`       | Indexed file: stat data, content hash, line count, syntax error                                                         |
| `symbols`     | Top-level declaration, class method or namespace member, with range, signature and JSDoc. Lines and columns are 1-based |
| `imports`     | `import`, `export … from`, `import()` or `require("…")`, with its target                                                |
| `exports`     | Exported name, or `export *`                                                                                            |
| `chunks`      | Piece of a file for search, at most 1000 characters, with its lines and the state of its embedding                      |
| `chunks_fts`  | The words of a chunk (FTS5)                                                                                             |
| `chunks_vec`  | The embedding of a chunk (`sqlite-vec`). Exists only after `embedPendingChunks()`                                       |
| `index_state` | Setting of the index itself, such as the embedding model of the vectors                                                 |

A constant or class property initialized with a function counts as a `function` or `method`. Declarations
inside a function are not listed. CommonJS `module.exports` is not read as an export. A file with a syntax
error, or nested too deeply to be parsed, has chunks but no symbols, imports or exports.

The `resolution` of an import is one of:

| Value        | Meaning                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `resolved`   | A file of the repository, stored in `resolved_path`. It may be one that is not indexed, such as JSON                       |
| `builtin`    | A Node.js module                                                                                                           |
| `external`   | A package or a URL                                                                                                         |
| `unresolved` | A path or `tsconfig` alias that leads nowhere, outside the repository or to a denied file; a specifier computed at runtime |

### Asking the graph

Every function takes the database and paths as stored, that is, the `path` that `resolveInRepo()` returns.
The results match the Zod schemas in `contracts.ts`.

| Function                               | Answer                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `getFileDependencies(db, path)`        | Every import of the file, resolved or not                                                                |
| `getFileDependents(db, path)`          | Every import that leads to the file                                                                      |
| `getDependencyGraph(db)`               | All files, with one edge per pair                                                                        |
| `getImpactRadius(db, path, maxDepth?)` | Direct and transitive dependents, with the shortest distance                                             |
| `findImportCycles(db)`                 | Groups of files that import each other                                                                   |
| `resolveExportChain(db, path, name)`   | The declaration behind an export: `resolved`, `external`, `ambiguous` or `not-found`                     |
| `findSymbols(db, query)`               | Symbols named `query` or starting with it, ignoring case; 50 at most unless `limit` (up to 500) is given |

All functions on imports take `{ includeTypeOnly }` as the last argument. It is `true` by default, except
in `findImportCycles()`: type-only imports are erased and cannot cause a cycle at runtime.

### Searching

```ts
searchCode(db, "user name", { pathPrefix: "src/", language: "typescript", limit: 10 }); // text only

const embedder = await createTransformersEmbedder(); // { offline: true } forbids the download
await embedPendingChunks({ db, vectors, embedder }); // after every scan; only new chunks are embedded
const found = await searchCodeHybrid(db, "how are symlinks rejected", { vectors, embedder });
if (found.mode === "fts-only") console.warn(found.vectorReason);
```

Full-text search finds an identifier as a whole, by its parts (`user name` finds `getUserName`) and by the
start of a word. Any query is allowed; it has no operators. The hybrid search adds chunks that are close in
meaning. A hit has the path, the lines, the symbol, a snippet, a score that is only comparable within one
search, and `matchedBy`: `fts`, `vector` or `both`. The vector part always returns the nearest chunks, even
if nothing is related, so a list of hits with `vector` only is a weak answer.

Vectors are optional. Without `sqlite-vec`, an embedder or vectors of the same model, `searchCodeHybrid()`
returns the text results and says why. On a Ryzen 5 3550H the model takes about 75 ms per chunk, and this
repository has about 500 chunks. `embedPendingChunks()` can be aborted with a `signal` and continued later.
With another model, all vectors are dropped and made again.

`validateCitation(db, "src/a.ts:10-20")` checks a citation against the index: format, path, and that the
lines exist. It returns the normalized range, or a code and a reason.

### Path inputs

`resolveInRepo()` is the only way to turn a path from outside into a file system path. It accepts `/`
and `\`, relative or absolute, and throws a `PathError`:

| Code           | Meaning                                                                          |
| -------------- | -------------------------------------------------------------------------------- |
| `INVALID`      | Empty, the root itself, a NUL character, an NTFS stream or a drive-relative path |
| `OUTSIDE_ROOT` | Leaves the repository, directly or through a link                                |
| `DENIED`       | Denied by name, directly or through a link                                       |
| `NOT_FOUND`    | Inside the repository but does not exist                                         |
| `NOT_INDEXED`  | Thrown by the graph functions: the index does not know this path                 |
