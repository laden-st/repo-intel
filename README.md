# repo-intel

Local, offline-first index of a TypeScript/JavaScript repository, meant to answer questions about
its code from a CLI, an MCP server and a web UI.

**Status:** the `repo-intel` command line scans a repository, once or after every change, answers questions about its imports, exports
and symbols, lists what the changes since a commit can affect, and searches the code by text and, if wanted, by meaning. `repo-intel mcp` and
`repo-intel serve` answer the same questions for MCP clients and over HTTP. With `--ui`, the latter also serves the web UI, which
shows the import graph and searches in a browser. All of it is built on `@repo-intel/core`, and can be installed as one
package. It is not published yet.

## Setup

Needs Node.js 26.15.1 or newer and pnpm 11. Earlier 26.x versions have a critical vulnerability in
`JSON.parse()` (CVE-2026-143945), and `pnpm install` refuses them.

```sh
node -v          # must print v26.15.1 or newer; with nvm: nvm use 26.15.1
pnpm install
```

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

### Installing it

```sh
pnpm build
cd dist/npm && pnpm pack                                        # laden-st-repo-intel-0.1.0.tgz
npm install --global --ignore-scripts <path to the .tgz>        # then: repo-intel --help
```

The package is called `@laden-st/repo-intel` and the command `repo-intel`. An installation takes about 500 MB, most of it for the
runtime of the embedding model. Two dependencies have install scripts that are not needed, hence `--ignore-scripts`: on Linux, one of
them would download libraries for graphics cards, and pnpm reports both as an error.

## Command line

```sh
node packages/cli/src/index.ts index --repo <path>              # scan, then embed what is new
node packages/cli/src/index.ts search "user name" --repo <path>
```

This is the same as `repo-intel <command>` of an installed package.

From the root of this repository, `pnpm --silent repo-intel <command>` is the same. With
`pnpm --filter @repo-intel/cli start <command>`, relative paths start at `packages/cli`, so give `--repo` as an
absolute path.

| Command                            | What it does                                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `index`                            | Brings the index up to date. `--no-vectors` leaves out the embeddings and does not load the model; `--batch-size <n>` |
| `watch`                            | `index` again [after every change](#keeping-the-index-up-to-date), with the same options                              |
| `status`                           | What the index holds, files that could not be parsed, and `tsconfig.json` or similar that could not be loaded         |
| `search <query>`                   | `--limit <n>`, `--path <prefix>`, `--lang <language>`, `--fts-only` (or `--no-vectors`)                               |
| `symbol <query>`                   | Symbols by name or the start of a name. `--limit <n>`                                                                 |
| `deps <path>`, `dependents <path>` | What a file imports, and what imports it. `--no-type-only`                                                            |
| `cycles`                           | Files that import each other. `--include-type-only`                                                                   |
| `impact <path>`                    | Every file that a change can affect. `--depth <n>`, `--no-type-only`                                                  |
| `diff`                             | [What the changes since a commit can affect](#what-a-change-can-affect). `--base <commit>`, `--depth <n>`             |
| `export <path> <name>`             | The declaration behind an export                                                                                      |
| `cite <citation>`                  | Checks `src/a.ts:10-20`                                                                                               |
| `serve`                            | The [HTTP server](#http-server), with `--ui` also the [web UI](#web-ui)                                               |
| `mcp`                              | The [MCP server](#mcp-server) for a client that starts it                                                             |

`serve` and `mcp` run until they are stopped and have options of their own. Every other command takes `--repo <path>` (default: the current directory), `--db <path>`, `--json` and `--help`. A
`<path>` is relative to the repository, and one that leads out of it or to a secret is refused. An argument that
starts with `-` goes last, after `--`: `search --limit 5 -- --repo`. Instead of a command, `--version` or `-V` prints the version.

- **The index** is `<repo>/.repo-intel/index.db`, with a `.gitignore` next to it. It holds the source code of the
  repository. Only `index` and `watch` create it, and only these two and a reindex through `serve` change it; everything else
  fails if it is missing. One of them can do so at a time: `index` fails if another program is updating the index, which the empty file
  `index.db-lock` next to it is for.
- **The model** is about 23 MB. `index` and `watch` download it from huggingface.co on first use, unless `--no-vectors` or
  `--offline` is given, and keep it in `~/.cache/repo-intel/models` or `--cache-dir`. `search` needs it only if the
  index has embeddings, and downloads it too if it is gone. If it cannot be had, the index is complete all the same, and
  the reason is in `stderr` and in `embedError`. With `--no-vectors`, nothing is downloaded; what `explain_with_llm` sends is
  decided by its key and by `--offline` (see [MCP server](#mcp-server)). If embedding takes longer than 5 s, `index` says how
  long the rest will take. It can be stopped, and goes on the next time.
- **Output:** `stdout` holds the result alone, with `--json` as one document that matches a schema in
  `contracts.ts`. Progress and errors go to `stderr`; after an error, `stdout` is empty. Nobody has to read `stderr`: if it is
  closed, every command goes on, also `watch`, `serve` and `mcp`, and what it would have said there is lost. If `stdout` is closed, a
  command ends, `watch` with its next result; only `serve` goes on.
- **Exit codes:** 0 done, also if files could not be parsed or embedded; 1 failed, or the citation is not valid;
  2 wrong usage; 130 interrupted, except for `watch`, which ends with 0 after Ctrl+C. After Ctrl+C, what was finished is kept, and the next `index` goes on from there. A second
  Ctrl+C does not wait. It can leave a small `repo-intel-scan-*` directory in the temporary directory, which an `index` after a week or more removes. After `diff`, it can be a `repo-intel-git-*` directory with the names of
  branches and tags, which nothing removes.
- **Files that crash the parser** or take longer than 60 s cost one restart of the scan. They are listed as
  `Parser crashed` or `Indexing timed out` and left alone until they change. After 50 crashes or 5 timeouts in one run,
  `index` stops with 1; run it again to go on. It also stops with 1 if the scan makes no progress for 60 s between files.

### Keeping the index up to date

`repo-intel watch` takes the options of `index` and prints a line for each update, with `--json` one document on each line. It starts one 0.2 s after the
last change, or after 2 s if the changes do not end. Run it next to `mcp` or `serve`: they see every update.

- What is never indexed does not wake it up: `node_modules`, `dist`, `.git`, `.repo-intel` and what `.gitignore` or `repo-intel.json` leave out.
- New code comes before embeddings. If the model cannot be had, `watch` says so once and goes on without it.
- While another program updates the index, it waits. If an update fails, for example because of a mistake in `repo-intel.json`, it says so and
  tries again after the next change. It ends with 1 if the first update fails or if the repository is gone.
- On Linux, it needs one watch of the system for each directory; if there are not enough, raise `fs.inotify.max_user_watches`. In WSL2, it does not
  notice changes below `/mnt`, nor does it on most network drives.

### What a change can affect

`repo-intel diff` lists the source files that have changed since the last commit, staged or not, and every file that depends on them. With `--base main`, they are
compared with the last commit that `main` and `HEAD` have in common, so it is about all of a branch. A name can be a branch, a tag or a hash, also with `~2` or `^`.

```text
Changed since 4f1c2d9a01:
M  src/utils/math.ts
D  src/old.ts  (not in the index: what depends on it is not known)

Can be affected:
1  src/utils/index.ts
2  src/index.ts
```

- The answer comes from the index, so run `index` first or keep `watch` running. New files are listed as soon as they are indexed.
- For a deleted file, relative imports that lead nowhere now are followed. Those through an alias are not.
- Only source files count, and others that a source file imports, such as JSON. A file has not changed if it only has the line ends of Windows instead of
  those of Unix.
- It needs git in `PATH`, and `--repo` has to be the top directory of a working tree, which can be a linked one. The settings of the repository are not used, since they
  can make git start programs: see ADR 43 in [docs/DECISIONS.md](docs/DECISIONS.md). A repository that borrows objects from another one is refused.

### Leaving out files

An optional `repo-intel.json` at the root of the repository leaves out files and directories that are committed but not worth an index:

```json
{ "exclude": ["packages/legacy/", "**/__fixtures__/", "*.generated.ts"] }
```

The patterns are those of `.gitignore`, with `/` on every system and without `!`. This is the only setting, and it can only leave out more: nothing in this file brings back what
`.gitignore` or the list of [what is never indexed](#what-is-never-indexed) leaves out. It is also the way to leave out what Yarn puts next to the
code, such as `.pnp.cjs` and `.yarn/`, if it is committed. If the file has a mistake, another key or more than 64 KiB, the
scan fails and says why, and the index stays as it was.

## MCP server

An MCP client such as Claude Code or an editor starts `repo-intel mcp` and talks to it over stdin and stdout.
The index has to exist already; the server never creates or changes it. A client is typically configured like
this:

```json
{
  "mcpServers": {
    "repo-intel": {
      "command": "node",
      "args": ["<path to this repository>/packages/cli/src/index.ts", "mcp", "--repo", "<path>"]
    }
  }
}
```

With an installed package, `"command": "repo-intel"` and `"args": ["mcp", "--repo", "<path>"]` do the same. On Windows this is a `.cmd` file, which some
clients cannot start: they need `node` and the path of `lib/cli/src/index.js` in the package.

| Tool                 | What it does                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `search_code`        | Finds code: `query`, `limit`, `pathPrefix`, `language`, `ftsOnly`                                                  |
| `find_symbol`        | Finds declarations by name or its start: `query`, `limit`                                                          |
| `trace_dependencies` | `path` and `direction`: `deps`, `dependents` or `impact`, the last one with `maxDepth`; `includeTypeOnly`          |
| `resolve_export`     | Follows re-exports to the declaration: `path`, `exportName`                                                        |
| `find_cycles`        | Files that import each other: `includeTypeOnly`                                                                    |
| `explain_with_llm`   | Has a language model answer from the code: `question`, `path` (a file or directory), `limit` (up to 30), `ftsOnly` |

The resources `repo-intel://status` and `repo-intel://graph` hold what `status` prints and the whole import graph.
A resource over 1,000,000 characters is refused.

- **Options:** `--repo <path>` (default: the current directory), `--db <path>`, `--no-vectors`, `--offline`,
  `--cache-dir <path>`, `--help`.
- **Network:** the first five tools never use it. The embedding model is not downloaded either: run
  `repo-intel index` once without `--offline`. Without the model, `search_code` searches by words and says why.
- **`explain_with_llm`** needs `REPO_INTEL_LLM_API_KEY`, `REPO_INTEL_LLM_BASE_URL` (such as
  `https://api.example.com/v1`) and `REPO_INTEL_LLM_MODEL` in the environment, for any service with an
  OpenAI-compatible `POST /chat/completions`. It sends the question and up to 40,000 characters of code there. If one
  is missing, or with `--offline`, the result is `{ "available": false, "reason": "…" }`. `verifiedCitations` in the
  answer exist in the index, `rejectedCitations` do not. That a citation exists does not prove the answer.
- **Output:** `stdout` holds the protocol alone, apart from `--help`; everything else goes to `stderr`. Exit codes: 0 after the client has
  gone or a signal, 1 if there is no index, 2 for wrong usage, 130 after a signal while
  it is already stopping, which then does not wait for anything.

## HTTP server

```sh
node packages/cli/src/index.ts serve --repo <path>              # http://127.0.0.1:4783
```

It takes the options of the MCP server, `--port <n>` (0 for any free port) and `--ui` for the [web UI](#web-ui). It prints its address to `stdout` and
stops on Ctrl+C, also in the middle of a reindex, of which the finished part is kept. A second Ctrl+C does not wait
for anything (exit code 130). The index has to exist already.

| Route                         | Answer                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| `/`, `/icon.svg`, `/assets/…` | Only with `--ui`: the page and its four files, from a fixed list                               |
| `/mcp`                        | The MCP server, over Streamable HTTP without sessions                                          |
| `GET /api/health`             | `{ "ok": true, "version": "…" }`                                                               |
| `GET /api/status`             | What the index holds                                                                           |
| `GET /api/search?q=`          | `limit`, `path` (a prefix), `lang`, `ftsOnly`                                                  |
| `GET /api/symbols?q=`         | `limit`                                                                                        |
| `GET /api/graph`              | `includeTypeOnly` (default: `true`)                                                            |
| `GET /api/cycles`             | `includeTypeOnly` (default: `false`)                                                           |
| `GET /api/deps?path=`         | `includeTypeOnly` (default: `true`)                                                            |
| `GET /api/dependents?path=`   | `includeTypeOnly` (default: `true`)                                                            |
| `GET /api/impact?path=`       | `depth`, `includeTypeOnly` (default: `true`)                                                   |
| `GET /api/export?path=&name=` | The declaration behind an export                                                               |
| `GET /api/cite?value=`        | Whether a citation is valid                                                                    |
| `POST /api/reindex`           | Brings the index up to date and answers when it is done. Body: `{ "noVectors": true }` or none |

Answers match the schemas in `contracts.ts`. Errors are `{ "error": { "code", "message" } }`: 400 for wrong input, an
unknown parameter or an invalid path; 403 for a path that is denied or outside the repository, or a foreign `Host` or
`Origin`; 404 for a path that does not exist or is not indexed, and for an unknown route; 409 while another reindex or
another program updates the index; 413 for a body over 1 MiB; 500 without details, which are in `stderr`; 503 while the
server stops. A request that is not valid HTTP, or has `%2e%2e` in its path, gets a 400 without a body.

The server is for programs on this machine only, and any of them can use it: there is no login.

- It listens on `127.0.0.1`. No option changes that; `--host` with another address is refused.
- The `Host` header has to be `127.0.0.1`, `localhost` or `[::1]` with the port of the server. This stops websites
  that point their own domain to this machine (DNS rebinding).
- A request with an `Origin` header, which browsers send, is refused unless the origin is the server itself or was
  allowed with `--cors-origin http://localhost:5173`. Only origins on this machine can be allowed.
- These rules hold for the page of `--ui` as well. It is the only answer that a browser may run scripts for, and only those of
  this server.

## Web UI

It needs an index that exists already, and in this repository `pnpm build` once:

```sh
node packages/cli/src/index.ts serve --ui --repo <path>         # http://127.0.0.1:4783
```

The page has to be opened as `127.0.0.1` or `localhost`; under any other address the server refuses its requests, as it does
those of other websites. It loads nothing from other hosts.

To work on the page itself, run `serve` in one terminal and Vite in another:

```sh
pnpm --filter @repo-intel/web dev                               # http://127.0.0.1:5173
```

`pnpm --filter @repo-intel/web preview` shows the built page on port 4173. Both pass `/api` on to
`http://127.0.0.1:4783`, or to the address in the environment variable `VITE_API_TARGET`. The server needs no
`--cors-origin` for that.

| View         | What it shows                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| **Graph**    | Files and imports; cycles in red, type-only imports dashed, files that are not indexed with cut corners |
| **Search**   | `search` with its filters, whether vectors were used and why not, and what found each hit               |
| **Symbols**  | Declarations by name or its start, with signature and documentation                                     |
| **Citation** | Whether `src/a.ts:10-20` exists in the index                                                            |

- **A file** in the graph or in the list next to it opens the inspector: what it imports, what imports it, every file
  that a change can affect, colored by distance, and the declaration behind an export. A path in any other view leads
  there too.
- **What is around a file:** "The graph shows" in the inspector leaves only the files within 1 to 4 imports of it: what it
  imports, directly or not, and what imports it. The path filter then applies to these. A file that is not drawn there takes
  over when it is opened, and "Show all files" ends it.
- **Large repositories:** up to 300 files with 750 imports are arranged neatly, and up to 2000 files with 4000 imports quickly,
  both outside of the page, which stays usable. If that is not enough, files that are not indexed, such as declaration files
  and JSON, are left out of the drawing, and the page says how many. If there is still too much, nothing is drawn until a filter
  leaves less. The list counts all files in any case and shows the first 300. The force layout is for up to 300 files and stops after 8 s.
- **Reindex** in the header is `POST /api/reindex`. Afterwards every view reads its data again.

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
| `packages/web/src/lib/`                   | Functions without DOM: which part is shown and fits, elements, marks, choice of the layout, errors       |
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
| `packages/core/test/link-cases.ts`        | Links that lead outside, for the tests with the pipe and with `strace`                                   |
| `fixtures/sample-ts-repo/`                | Small project full of traps, described in its [README](fixtures/sample-ts-repo/README.md)                |
| `.githooks/pre-commit`                    | Runs `oxlint` and `oxfmt --check` before every commit                                                    |
| `packaging/build.ts`                      | Makes the package in `dist/npm`: JavaScript, the page, manifest and licenses                             |
| `packaging/package.test.ts`               | Installs the package and runs it                                                                         |
| `packaging/README.md`                     | The README of the package                                                                                |
| `LICENSE`                                 | MIT. The licenses of what is in the page are in `THIRD_PARTY_NOTICES` of the package                     |
| `.github/workflows/ci.yml`                | Checks on three systems, the package, the browser tests and `pnpm audit`                                 |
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
`pnpm-workspace.yaml` at the root changed, the imports of all other files are resolved again from the
database, without parsing. The path aliases of a file come from the closest `tsconfig.json` or `jsconfig.json`; in a
directory with both, the first one counts. One that cannot be loaded is reported in `result.warnings`, provided
that a file with imports depends on it. This includes one that leads out of the repository through `extends` or
`references`. Its directory then has no path aliases; those of a directory above do not apply. The file that
declares the packages of a monorepo is reported too if it cannot be understood.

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
