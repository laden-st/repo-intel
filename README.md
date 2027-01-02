# repo-intel

[![CI](https://github.com/laden-st/repo-intel/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/laden-st/repo-intel/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 26.15.1](https://img.shields.io/badge/node-%3E%3D%2026.15.1-brightgreen.svg)](https://nodejs.org)

Local, offline-first index of a TypeScript/JavaScript repository. It answers questions about the code: what a file imports and
what imports it, what a change can affect, where something is declared, and where something is done. It does so on the
command line, for MCP clients, over HTTP and in the browser.

**Full User Guide:** [docs/GUIDE.md](docs/GUIDE.md) (English) | [docs/GUIDE.ru.md](docs/GUIDE.ru.md) (Русский)

## Quick start

```sh
node -v                                                   # must print v26.15.1 or newer
npm install --global --ignore-scripts @laden-st/repo-intel
cd /home/me/shop                                          # your repository
repo-intel index                                          # the first time, it downloads a model of about 23 MB
repo-intel serve --ui                                     # http://127.0.0.1:4783, until Ctrl+C
```

To connect Claude Code, run this in the same directory, with the absolute path of your repository:

```sh
claude mcp add --transport stdio repo-intel -- repo-intel mcp --repo /home/me/shop
```

On Windows, `repo-intel` and this Node.js have to be in the `PATH` of Claude Code; if not, see [Windows](docs/GUIDE.md#windows) in the guide. Two more things to try:

```sh
repo-intel search "user name"
repo-intel impact src/utils/math.ts                       # every file that a change in it can affect
```

With `--no-vectors`, `index` downloads nothing, and search works by words only. `--repo <path>` names another repository than the current directory. The index is `.repo-intel/index.db` in
the repository, which git ignores.

## What it does

- **Search** by words, by parts of identifiers (`user name` finds `getUserName`) and, with a small local model, by meaning.
- **Imports:** what a file depends on, what depends on it, cycles, and the declaration behind a chain of re-exports. It understands path aliases
  of `tsconfig.json` and `jsconfig.json`, packages of a monorepo and CommonJS.
- **Impact:** every file that a change in one file can affect, or all changes of a branch.
- **Incremental:** only changed files are parsed again, with `index` on demand or with `watch` after every change.
- **MCP server** with six tools that only read, for clients such as Claude Code or an editor.
- **Web UI** with the import graph, search, symbols and impact. With more than 100 indexed files, it starts with files and folders to begin at. Type-only imports are left out until you tick
  their box, and Search and Symbols show examples.
- **Local:** everything runs on your machine without a key or an account, apart from one optional tool that asks a language model of your choice. See [Network and security](#network-and-security).

## What it is not

- **No call graph and no type checker.** It knows which file imports which names, not who calls a function.
- **Only TypeScript and JavaScript,** and one repository for each index.
- **No service for a team.** The server is for this machine only and has no login.

## Installation

Needs Node.js 26.15.1 or newer, which the program does not check itself, and about 500 MB, most of it for the runtime of the embedding model.

```sh
npm install --global --ignore-scripts @laden-st/repo-intel      # then: repo-intel --help
```

Or in a project, with one of these:

```sh
npm install --ignore-scripts @laden-st/repo-intel               # then: npx repo-intel --help
pnpm add --ignore-scripts @laden-st/repo-intel                  # then: pnpm exec repo-intel --help
```

- **`--ignore-scripts`:** two dependencies have install scripts that are not needed. On Linux, one of them would download libraries for
  graphics cards, and pnpm reports both as an error.
- **The name of the command:** `@metaframelabs/repo-intelligence` and `@ekaone/repo-intel` are other projects, but they install a command `repo-intel` too. Only
  one of the three can be installed globally. Next to one of them, install this package in a project.
- **`npx` or `pnpm exec`:** use the one that belongs to the installation. On Windows, `npx repo-intel` fails where pnpm installed the package.
- **From source:** with pnpm 11, run `pnpm install` and `pnpm build` in this repository, then `pnpm pack` in `dist/npm`. It makes
  `laden-st-repo-intel-0.2.1.tgz`, whose path takes the place of `@laden-st/repo-intel` above.

## Commands

| Command                            | What it does                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| `index`                            | Brings the index up to date                                                        |
| `watch`                            | Does the same after every change, until Ctrl+C                                     |
| `status`                           | What the index holds, and what could not be parsed or loaded                       |
| `search <query>`                   | Finds code by words and by meaning                                                 |
| `symbol <query>`                   | Finds declarations by name or the start of a name                                  |
| `deps <path>`, `dependents <path>` | What a file imports, and what imports it                                           |
| `impact <path>`                    | Every file that a change in a file can affect                                      |
| `diff`                             | The same for all changes since the last commit, or with `--base main` for a branch |
| `cycles`                           | Files that import each other                                                       |
| `export <path> <name>`             | The declaration behind an export                                                   |
| `cite <citation>`                  | Checks whether `src/a.ts:10-20` exists                                             |
| `serve`                            | The HTTP server on `127.0.0.1`, with `--ui` also the web UI                        |
| `mcp`                              | The MCP server for a client that starts it                                         |

`repo-intel <command> --help` lists the options. Every command but `serve` and `mcp` takes `--json`. The exit code is 0 if it is done, 1 if it failed or a citation is not
valid, 2 for wrong usage and 130 if it was interrupted. The [guide](docs/GUIDE.md) has the details.

### Leaving out files

An optional `repo-intel.json` at the root of the repository leaves out files that are committed but not worth an index, with the patterns of `.gitignore`:

```json
{ "exclude": ["packages/legacy/", "**/__fixtures__/", "*.generated.ts"] }
```

It can only leave out more than [what is never indexed](#what-is-never-indexed) anyway. If it has a mistake, the scan fails and says why.

## MCP server

An MCP client starts `repo-intel mcp`. Run `repo-intel index` first; the server never creates or changes the index.

```json
{
  "mcpServers": {
    "repo-intel": { "command": "repo-intel", "args": ["mcp", "--repo", "<path>"] }
  }
}
```

On Windows this is a `.cmd` file, which some clients cannot start: they need `node` as the command, and the path of `lib/cli/src/index.js` in the package as the first argument.

The tools are `search_code`, `find_symbol`, `trace_dependencies`, `resolve_export`, `find_cycles` and `explain_with_llm`; the resources `repo-intel://status` and `repo-intel://graph`. `repo-intel serve` has the same server at `/mcp`,
next to an HTTP API under `/api`.

## Network and security

- **The index holds the source code** of the repository, but never `.env*`, key files, `node_modules` and the like: see [what is never indexed](#what-is-never-indexed).
- **Two things use the network.** `index` and `watch` download the embedding model from huggingface.co on first use, and `search` does if the index has
  embeddings and the model is gone. `explain_with_llm` sends code to a language model, but only if you set `REPO_INTEL_LLM_API_KEY`, `REPO_INTEL_LLM_BASE_URL` and
  `REPO_INTEL_LLM_MODEL`. `--offline` forbids both.
- **The server** listens on `127.0.0.1` only and refuses requests of websites. There is no login: every program on this machine can use it.
- **A repository that you do not trust:** the scan follows no link out of it, and `diff` does not use its git settings, which could start programs. Delete a `.repo-intel` that comes with it, since
  its answers can be wrong. What remains open is in [docs/DECISIONS.md](docs/DECISIONS.md), ADR 6, 11 and 43.
- **Vulnerabilities:** please [report them privately](https://github.com/laden-st/repo-intel/security/advisories/new), not in an issue.

## Development

Earlier versions of Node.js 26 than 26.15.1 have a critical vulnerability in `JSON.parse()` (CVE-2026-143945), and `pnpm install` refuses them.

```sh
node -v          # must print v26.15.1 or newer; with nvm: nvm use 26.15.1
pnpm install
node packages/cli/src/index.ts index --repo <path>              # the same as repo-intel index
```

From the root of this repository, `pnpm --silent repo-intel <command>` is the same. With
`pnpm --filter @repo-intel/cli start <command>`, relative paths start at `packages/cli`, so give `--repo` as an
absolute path.

`pnpm install` also makes git run `oxlint` and `oxfmt --check` before every commit (`.githooks/pre-commit`). If one of them finds something, there is
no commit; `pnpm format` repairs the format. If there was nothing left to install, `pnpm run prepare` does it by itself.

Only the web UI has to be built before it can be used, with `pnpm build`. Node runs all other `.ts` files directly.

| Command             | What it does                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`    | Type-checks every package and the fixture with `tsc`                                               |
| `pnpm lint`         | `oxlint`, then `oxfmt --check`                                                                     |
| `pnpm format`       | Formats in place with `oxfmt`                                                                      |
| `pnpm test`         | Runs `node --test` in every package; temporary files go to the OS tmpdir                           |
| `pnpm build`        | Builds the web UI into `packages/web/dist`, and the package that can be installed into `dist/npm`  |
| `pnpm e2e`          | Builds the web UI and tests it in Chromium, Firefox and WebKit, served by `serve --ui` and by Vite |
| `pnpm test:package` | Builds the package, installs it into an empty directory and runs it there                          |

The tests need git. They use no network, only `127.0.0.1`; `pnpm test:package` asks the registry for what pnpm has not stored yet. One test
runs the real embedding model and is skipped unless asked for; it downloads about 23 MB on first use, to `~/.cache/repo-intel/models` or to `REPO_INTEL_MODEL_CACHE`:

```sh
REPO_INTEL_REAL_EMBEDDINGS=1 pnpm test                  # PowerShell: $env:REPO_INTEL_REAL_EMBEDDINGS = "1"
```

`pnpm e2e` needs the browsers of Playwright, about 1.2 GB on disk, which nothing downloads by itself:

```sh
pnpm --filter @repo-intel/web exec playwright install chromium firefox webkit
```

What a system cannot show is skipped with a reason. The tests of signals do not run on Windows. That no link is
followed out of a repository is checked with a named pipe on Windows, and on Linux with `strace`, which has to be
installed; there is no such check for macOS. `.github/workflows/ci.yml` runs the checks on Linux, Windows and
macOS, and the browsers on Linux.

### Working on the web UI

Run `serve` in one terminal and Vite in another:

```sh
node packages/cli/src/index.ts serve --repo <path>              # the API, on http://127.0.0.1:4783
pnpm --filter @repo-intel/web dev                               # the page, on http://127.0.0.1:5173
```

`pnpm --filter @repo-intel/web preview` shows the built page on port 4173. Both pass `/api` on to
`http://127.0.0.1:4783`, or to the address in the environment variable `VITE_API_TARGET`. The server needs no
`--cors-origin` for that.

## Repository map

| Path                                      | Contents                                                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/cli/src/index.ts`               | Entry point of the `repo-intel` command                                                                  |
| `packages/cli/src/run.ts`                 | Runs a command; exit codes                                                                               |
| `packages/cli/src/args.ts`                | Commands, options and help, read with `parseArgs`                                                        |
| `packages/cli/src/commands/`              | `index`, `watch`, `search`, `diff`, and those that only read (`query.ts`); `serve` and `mcp` are outside |
| `packages/cli/src/interrupt.ts`           | Turns Ctrl+C into an abort                                                                               |
| `packages/cli/src/output.ts`              | JSON and text output without control characters                                                          |
| `packages/cli/test/`                      | Tests that run the command as a process, without network, and send it signals                            |
| `packages/mcp/src/index.ts`               | Public API of `@repo-intel/mcp`                                                                          |
| `packages/mcp/src/stdio.ts`               | `runMcp()`: the command `mcp`                                                                            |
| `packages/mcp/src/server.ts`              | `createRepoIntelMcpServer()`: tools and resources, for any transport                                     |
| `packages/mcp/src/context.ts`             | `openContext()`: what all requests share; `searchIndex()`                                                |
| `packages/mcp/src/explain.ts`             | `explain_with_llm`: chooses the code, builds the prompt, checks the citations                            |
| `packages/mcp/src/llm.ts`                 | Settings of the language model, and the request to it                                                    |
| `packages/mcp/src/errors.ts`              | Which errors a client may see                                                                            |
| `packages/mcp/src/options.ts`             | Command line options of both servers                                                                     |
| `packages/mcp/test/`                      | Tests with a real MCP client, and with a language model service on `127.0.0.1`                           |
| `packages/server/src/index.ts`            | Public API of `@repo-intel/server`                                                                       |
| `packages/server/src/run.ts`              | `runServer()`: the command `serve`                                                                       |
| `packages/server/src/ui.ts`               | The files and the Content-Security-Policy of the page, for `--ui`                                        |
| `packages/server/src/args.ts`             | Its options and help                                                                                     |
| `packages/server/src/serve.ts`            | `startServer()`: listens on `127.0.0.1`, stops in an orderly way                                         |
| `packages/server/src/app.ts`              | `createApp()`: the routes and the MCP endpoint                                                           |
| `packages/server/src/security.ts`         | `Host` and `Origin` checks, CORS, headers                                                                |
| `packages/server/src/errors.ts`           | Errors as JSON with a status                                                                             |
| `packages/server/test/`                   | Tests over real HTTP requests on `127.0.0.1`, and with signals                                           |
| `packages/web/src/app.tsx`                | The page: header, views, the selected file                                                               |
| `packages/web/src/api.ts`                 | Client of the HTTP API; checks every answer with its schema                                              |
| `packages/web/src/load.ts`                | Requests in a memo, aborted when they are out of date                                                    |
| `packages/web/src/elk.ts`                 | Runs ELK in a Web Worker                                                                                 |
| `packages/web/src/styles.css`             | Tailwind, and the colors of the page and the graph                                                       |
| `packages/web/src/components/`            | The views; `graph-canvas.tsx` is the only one that knows Cytoscape.js                                    |
| `packages/web/src/lib/`                   | Functions without DOM: the start screen, which part is shown and fits, layout, examples, errors          |
| `packages/web/proxy.ts`                   | Passes `/api` on without weakening the checks of the server                                              |
| `packages/web/vite.config.ts`             | Vite; names of the built files, their licenses, and the policy from `server/src/ui.ts`                   |
| `packages/web/test/`                      | Tests of `lib/`, the client, the proxy and the rules for the sources                                     |
| `packages/web/e2e/`                       | What a user does (`scenarios.ts`), in each of three browsers, with `serve --ui` and Vite                 |
| `packages/core/src/index.ts`              | Public API of `@repo-intel/core`                                                                         |
| `packages/core/src/contracts.ts`          | Zod schemas and types of every public output; also `@repo-intel/core/contracts`                          |
| `packages/core/src/db/open.ts`            | `openDatabase()`: pragmas, `sqlite-vec`, migrations                                                      |
| `packages/core/src/db/location.ts`        | `locateIndex()`, `openExistingIndex()`                                                                   |
| `packages/core/src/db/lock.ts`            | `lockIndex()`: one update of an index at a time                                                          |
| `packages/core/src/db/reader.ts`          | `openIndexReader()`: a connection for programs that run for long                                         |
| `packages/core/src/db/sqlite.ts`          | The only import of `node:sqlite`                                                                         |
| `packages/core/src/db/migrations.ts`      | Schema, versioned with `PRAGMA user_version`                                                             |
| `packages/core/src/db/files.ts`           | Queries on the `files` table                                                                             |
| `packages/core/src/db/code.ts`            | Writes `symbols`, `imports` and `exports`                                                                |
| `packages/core/src/db/chunks.ts`          | Writes `chunks` and `chunks_fts`; pending and finished embeddings                                        |
| `packages/core/src/db/state.ts`           | Reads and writes `index_state`                                                                           |
| `packages/core/src/db/status.ts`          | `getIndexStatus()`                                                                                       |
| `packages/core/src/db/limits.ts`          | `assertLimit()`: checks a limit before SQLite gets it                                                    |
| `packages/core/src/db/transaction.ts`     | `withTransaction()`, `withSnapshot()`, and batches of small units of work                                |
| `packages/core/src/db/vector.ts`          | Loads `sqlite-vec`; creates, resets and cleans up `chunks_vec`                                           |
| `packages/core/src/fs/paths.ts`           | `openRepoRoot()`, `resolveInRepo()`, `followLinks()`: confinement of every path input                    |
| `packages/core/src/fs/policy.ts`          | What is never indexed: names, binary, minified, private keys, size; languages                            |
| `packages/core/src/fs/config.ts`          | `repo-intel.json`: what a repository leaves out                                                          |
| `packages/core/src/fs/walk.ts`            | Directory walk with nested `.gitignore` support                                                          |
| `packages/core/src/fs/scan.ts`            | `scanRepo()`: finds what changed and hands it to the indexer; `recordUnparsable()`                       |
| `packages/core/src/scan/update.ts`        | `updateIndex()`: scan, then embed; for the command line and the HTTP server                              |
| `packages/core/src/scan/watch.ts`         | `watchIndex()`: an update after every change                                                             |
| `packages/core/src/scan/tree-watcher.ts`  | `watchTree()`: reports changes in a repository, without following links                                  |
| `packages/core/src/scan/isolated.ts`      | `scanIsolated()`: scans in a child process, goes on after a crash or a timeout                           |
| `packages/core/src/scan/child.ts`         | The child process                                                                                        |
| `packages/core/src/scan/journal.ts`       | The note of what the child works on, and its heartbeat                                                   |
| `packages/core/src/scan/temporary.ts`     | The directory for the journals; removes those of scans that were killed                                  |
| `packages/core/src/version.ts`            | The version of the program, also of the published package                                                |
| `packages/core/src/terminal.ts`           | `escapeControls()`, for text from a repository; also `@repo-intel/core/terminal`                         |
| `packages/core/src/ast/indexer.ts`        | `createCoreIndexer()`, `INDEXER_VERSION`, repeated import resolution                                     |
| `packages/core/src/ast/parse.ts`          | `parseFile()`: runs `oxc-parser` on one file                                                             |
| `packages/core/src/ast/symbols.ts`        | Declarations with their range, signature and JSDoc                                                       |
| `packages/core/src/ast/modules.ts`        | Imports and exports in every syntactic form                                                              |
| `packages/core/src/ast/commonjs.ts`       | What a CommonJS file exports: assignments to `module.exports` and `exports.x`                            |
| `packages/core/src/ast/lines.ts`          | Converts offsets into lines and columns                                                                  |
| `packages/core/src/ast/resolve.ts`        | Import specifier → repository path, confined to the root                                                 |
| `packages/core/src/ast/lookups.ts`        | Whether `oxc-resolver` may look for a path without following a link to the outside                       |
| `packages/core/src/ast/workspace.ts`      | Finds the packages of a monorepo and decides which imports mean them                                     |
| `packages/core/src/ast/package-entry.ts`  | `exports` and `main` of a `package.json` → the source behind an import                                   |
| `packages/core/src/git/program.ts`        | `findGit()`: git, but never one from the repository                                                      |
| `packages/core/src/git/snapshot.ts`       | `openGitSnapshot()`: runs git without the settings of the repository                                     |
| `packages/core/src/git/changes.ts`        | `findChanges()`: compares the working tree with a commit                                                 |
| `packages/core/src/graph/dependencies.ts` | Dependencies, dependents, graph, impact radius                                                           |
| `packages/core/src/graph/diff.ts`         | `getDiffImpact()`: what the changes since a commit can affect                                            |
| `packages/core/src/graph/cycles.ts`       | `findImportCycles()`                                                                                     |
| `packages/core/src/graph/exports.ts`      | `resolveExportChain()`: from a barrel to the declaration                                                 |
| `packages/core/src/graph/symbols.ts`      | `findSymbols()`: by name or prefix                                                                       |
| `packages/core/src/search/chunk.ts`       | `chunkFile()`: cuts a file into pieces for search                                                        |
| `packages/core/src/search/terms.ts`       | Splits identifiers; turns any query into a safe FTS5 expression                                          |
| `packages/core/src/search/embedder.ts`    | `Embedder`; `createTransformersEmbedder()` and `createLazyEmbedder()` for the real model                 |
| `packages/core/src/search/embed.ts`       | `embedPendingChunks()`                                                                                   |
| `packages/core/src/search/search.ts`      | `searchCode()`, `searchCodeHybrid()`                                                                     |
| `packages/core/src/search/citation.ts`    | `validateCitation()`                                                                                     |
| `packages/core/src/search/excerpts.ts`    | `getExcerpts()`, `getFileExcerpts()`: whole pieces of code from the index                                |
| `packages/core/test/`                     | Tests; `helpers.ts` copies the fixture, `guard.ts` forbids the network to a process                      |
| `packages/core/test/git-repo.ts`          | Makes repositories with the real git                                                                     |
| `packages/core/test/processes.ts`         | Starts programs for tests that send signals; `waitUntil()`                                               |
| `packages/core/test/hold.ts`              | Holds the process that scans until a signal comes, for the tests that interrupt a scan                   |
| `packages/core/test/link-cases.ts`        | Links that lead outside, for the tests with the pipe and with `strace`                                   |
| `fixtures/sample-ts-repo/`                | Small project full of traps, described in its [README](fixtures/sample-ts-repo/README.md)                |
| `.githooks/pre-commit`                    | Runs `oxlint` and `oxfmt --check` before every commit                                                    |
| `packaging/build.ts`                      | Makes the package in `dist/npm`: JavaScript, the page, manifest and licenses                             |
| `packaging/package.test.ts`               | Installs the package and runs it                                                                         |
| `packaging/README.md`                     | The README of the package                                                                                |
| `LICENSE`                                 | MIT. The licenses of what is in the page are in `THIRD_PARTY_NOTICES` of the package                     |
| `.github/workflows/ci.yml`                | Checks on three systems, the package, the browser tests and `pnpm audit`                                 |
| `.github/workflows/publish.yml`           | For the tag of a version: tests, stages the package on npm, drafts the release on GitHub                 |
| `AGENTS.md`                               | Rules and orientation for coding agents: commands, invariants, where things are                          |
| `CHANGELOG.md`                            | What a release brings, and its known limitations                                                         |
| `docs/GUIDE.md`, `docs/GUIDE.ru.md`       | The user guide, in English and in Russian                                                                |
| `docs/DECISIONS.md`                       | Architecture decision records                                                                            |
| `docs/PROGRESS.md`                        | What is done, what comes next, and what has not been checked                                             |

## Using the core

It is not published on its own. This is for code in a package of this repository that depends on `@repo-intel/core`.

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

`openDatabase(path, { readOnly: true })` opens an existing index without changing it. A program that runs for long uses
`openIndexReader(path)`: `read()` gives several queries the same state of the index, and `reopen()` replaces the
connection without disturbing what still runs.

`scanRepo()` runs in the calling process, which a deeply nested file ends. A program that scans code it does not trust
calls `updateIndex()`, as the command line and the HTTP server do. It scans in a child process with `scanIsolated()`,
marks such a file, or one that takes too long, with `recordUnparsable()`, so that the next scan leaves it out, and embeds
what is new. If the index is being updated already, it throws an `IndexBusyError`. `watchIndex()` calls it again after every change.

In a browser, only `@repo-intel/core/contracts` and `@repo-intel/core/terminal` can be imported. Everything else needs
Node.js.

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

When any file was added, removed or renamed, or a JSON file such as `tsconfig.json` or `repo-intel.json`, or the
`pnpm-workspace.yaml` at the root changed, or the last scan had another `INDEXER_VERSION`, the imports of all
files that this scan did not parse are resolved again from the database. The path aliases of a file come from
the closest `tsconfig.json` or `jsconfig.json`; in a directory with both, the first one counts. One that cannot
be loaded is reported in `result.warnings`, provided that a file with imports depends on it. This includes one
that leads out of the repository through `extends` or `references`. Its directory then has no path aliases;
those of a directory above do not apply. The file that declares the packages of a monorepo is reported too if it
cannot be understood.

### What is never indexed

- **Denied by name**, in any letter case and at any depth: `.env*`, key and certificate files
  (`*.pem`, `*.key`, `id_rsa*`, …), credential files (`.npmrc`, `.netrc`, …), `node_modules`, `dist`,
  `.git`, `.repo-intel`. No setting turns this off, and `resolveInRepo()` rejects these paths too.
- **Matched by a `.gitignore`** inside the repository, or by [`repo-intel.json`](#leaving-out-files) at its root.
- **Symlinks and junctions.** The scan never follows them. An import or a path input may go through one that stays in the
  repository. One that leads outside is refused before anything touches its target.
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
| `exports`     | Exported name, `export *`, or what a CommonJS file assigns to `module.exports` and its properties                       |
| `chunks`      | Piece of a file for search, at most 1000 characters, with its lines and the state of its embedding                      |
| `chunks_fts`  | The words of a chunk (FTS5)                                                                                             |
| `chunks_vec`  | The embedding of a chunk (`sqlite-vec`). Exists only after `embedPendingChunks()`                                       |
| `index_state` | Setting of the index itself, such as the embedding model of the vectors                                                 |

A constant or class property initialized with a function counts as a `function` or `method`. Declarations
inside a function are not listed. In a file without `export`, assignments to `module.exports`, `module.exports.x` and
`exports.x` at the top level are exports, and `require()` in them leads on to the other file. Those in a function or
an `if` are not seen, nor `Object.assign(exports, …)` and `Object.defineProperty(exports, …)`; see ADR 40. A file that the parser
gives up on, such as one with a missing brace or nested too deeply, has chunks but no symbols, imports or
exports. After an error that the parser recovers from, such as a misplaced decorator, it has them all the same.

The `resolution` of an import is one of:

| Value        | Meaning                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `resolved`   | A file of the repository, stored in `resolved_path`. It may be one that is not indexed, such as JSON                       |
| `builtin`    | A Node.js module                                                                                                           |
| `external`   | A package from elsewhere, or a URL                                                                                         |
| `unresolved` | A path or alias of `paths` that leads nowhere, outside the repository or to a denied file; a specifier computed at runtime |

In a monorepo, an import of a neighboring package is `resolved` to its source, without `pnpm install` or a
build: where its `exports` or `main` name a file in `dist`, the import leads to the one in `src` that it is
made from. Installing or building them later does not change that, unless something else is installed under this name. This works for packages
that are declared in `pnpm-workspace.yaml` or in `workspaces` of the
`package.json` at the root. If there is no such source, the import is `external`. The rules are in ADR 35 in
[docs/DECISIONS.md](docs/DECISIONS.md).

### Asking the graph

Every function takes the database and paths as stored, that is, the `path` that `resolveInRepo()` returns.
The results match the Zod schemas in `contracts.ts`.

| Function                               | Answer                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `getFileDependencies(db, path)`        | Every import of the file, resolved or not                                                                |
| `getFileDependents(db, path)`          | Every import that leads to the file                                                                      |
| `getDependencyGraph(db)`               | All files, with one edge per pair                                                                        |
| `getImpactRadius(db, path, maxDepth?)` | Direct and transitive dependents, with the shortest distance                                             |
| `getDiffImpact({ db, root, base })`    | What the changes since a commit can affect. Asks git, so it is asynchronous                              |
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
repository has about 2,200 chunks. `embedPendingChunks()` can be aborted with a `signal` and continued later.
With another model, all vectors are dropped and made again.

`validateCitation(db, "src/a.ts:10-20")` checks a citation against the index: format, path, and that the
lines exist. It returns the normalized range, or a code and a reason.

### Path inputs

`resolveInRepo()` is the only way to turn a path from outside into a file system path. It accepts `/`
and `\`, relative or absolute. It follows links itself and never looks at a target outside. It throws a `PathError`:

| Code           | Meaning                                                                             |
| -------------- | ----------------------------------------------------------------------------------- |
| `INVALID`      | Empty, the root itself, a NUL character, an NTFS stream or a drive-relative path    |
| `OUTSIDE_ROOT` | Leaves the repository, directly or through a link, whether or not the target exists |
| `DENIED`       | Denied by name, directly or through a link                                          |
| `NOT_FOUND`    | Inside the repository but does not exist                                            |
| `NOT_INDEXED`  | Thrown by the graph functions: the index does not know this path                    |
