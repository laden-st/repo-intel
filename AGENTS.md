# AGENTS.md

Rules and orientation for any coding agent, and for people who are new here. It says what does not change from day to day. The state of the work is in
[docs/PROGRESS.md](docs/PROGRESS.md), and the reasons are in [docs/DECISIONS.md](docs/DECISIONS.md) as numbered ADRs. If this file and the code disagree, the code is right: fix this file in the same change.

## Purpose

`repo-intel` makes a local index of one TypeScript/JavaScript repository and answers questions about it: imports, dependents, impact, cycles, symbols, exports, and search by words and by meaning. It does so on the command line, over MCP,
over HTTP and in a web UI. It is published on npm as `@laden-st/repo-intel`, its command is `repo-intel`, and its license is MIT.

It works offline and without keys. Only two things ever use the network: the first download of the embedding model, and the optional tool `explain_with_llm`. `--offline` forbids both.

## Start here

Read in this order, and only as far as the task needs:

1. This file.
2. [docs/PROGRESS.md](docs/PROGRESS.md): what is released, what is in work, open risks, and what was never checked.
3. [docs/DECISIONS.md](docs/DECISIONS.md): the ADRs for the area that you change. They name the alternatives that were rejected, so that nobody tries them again.
4. [README.md](README.md): overview, development, and the [repository map](README.md#repository-map) with every source file.
5. [docs/GUIDE.md](docs/GUIDE.md) and [docs/GUIDE.ru.md](docs/GUIDE.ru.md): what users are told about every command, option, error and limit.

## Workspace and dependencies

A pnpm workspace, ESM only. Node.js runs the `.ts` files directly (ADR 1); only the web UI and the published package are built.

| Part              | What it is                                                          | Depends on in the workspace |
| ----------------- | ------------------------------------------------------------------- | --------------------------- |
| `packages/core`   | Scan, parser, resolver, database, graph, search, `git`, Zod schemas | nothing                     |
| `packages/mcp`    | MCP server (stdio and HTTP), `explain_with_llm`                     | `core`                      |
| `packages/server` | HTTP API, MCP endpoint, delivery of the built page                  | `core`, `mcp`               |
| `packages/cli`    | The command `repo-intel`; starts all of the others                  | `core`, `mcp`, `server`     |
| `packages/web`    | The page, built by Vite                                             | `core`, two entry points    |
| `packaging/`      | Builds and tests the npm package; not a workspace package           | reads `core` and `server`   |
| `fixtures/`       | `sample-ts-repo`, a small project full of traps. Tests copy it      |                             |

- `core` imports none of the others. Keep it that way.
- The page may import only `@repo-intel/core/contracts` and `@repo-intel/core/terminal`, since the rest of `core` needs Node.js (ADR 31). Its Vite configuration and its browser tests also read files of `packages/server` by relative path.

### External dependencies

The ranges are in each `package.json`, and the exact versions in `pnpm-lock.yaml`. Do not add, remove or update one without the owner's yes.

| Where     | Package                                                                          | Role                                                                  |
| --------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| core      | `oxc-parser`                                                                     | Syntax trees                                                          |
| core      | `oxc-resolver`                                                                   | Import targets. The checks in front of it fit one version (ADR 11)    |
| core      | `sqlite-vec`                                                                     | Vector search in SQLite. SQLite itself is `node:sqlite`, with FTS5    |
| core      | `@huggingface/transformers`                                                      | The embedding model, on the CPU                                       |
| core      | `ignore`                                                                         | `.gitignore` patterns, also for `repo-intel.json`                     |
| core etc. | `zod`                                                                            | Schemas of all public outputs; also in `mcp` and `server`             |
| mcp       | `@modelcontextprotocol/server`                                                   | MCP SDK v2, also in `server`. Not the old `@modelcontextprotocol/sdk` |
| server    | `hono`, `@hono/node-server`                                                      | Routes and the HTTP server (ADR 29)                                   |
| web       | `solid-js`, `@solidjs/web`                                                       | UI. Version 2: the API of Solid 1 does not apply                      |
| web       | `cytoscape`, `elkjs`                                                             | Draw and arrange the graph (ADR 33). `elkjs` is under the EPL-2.0     |
| dev       | `typescript`, `@types/node`, `oxlint`, `oxfmt`                                   | Types, lint, format, for the whole workspace                          |
| dev, web  | `vite`, `@solidjs/vite-plugin`, `tailwindcss`, `@tailwindcss/vite`, `playwright` | Build of the page, styles, browser tests                              |
| dev       | `@modelcontextprotocol/client`                                                   | A real MCP client for the tests of `mcp` and `server`                 |

Tests use `node:test`. Do not bring in Vitest, ESLint, Prettier, `better-sqlite3`, React or an SDK of a language model provider.

### Where the important values live

| Value                           | Place                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js, at least 26.15.1       | `engines.node` in every `package.json`; `engineStrict` in `pnpm-workspace.yaml` refuses older ones; `NODE_VERSION` in both workflows                                                                    |
| pnpm                            | `packageManager` in the root `package.json`                                                                                                                                                             |
| Install scripts of dependencies | `allowBuilds` in `pnpm-workspace.yaml`: `onnxruntime-node` and `protobufjs` are `false`, neither is needed                                                                                              |
| `VERSION` of the program        | [packages/core/src/version.ts](packages/core/src/version.ts), the only place                                                                                                                            |
| `INDEXER_VERSION`               | [packages/core/src/ast/indexer.ts](packages/core/src/ast/indexer.ts). Raise it if the same source could give other rows; its comment lists the cases                                                    |
| `CHUNK_FORMAT`                  | [packages/core/src/search/chunk.ts](packages/core/src/search/chunk.ts). Change it only if the same text has to be embedded again                                                                        |
| `SCHEMA_VERSION`                | [packages/core/src/db/migrations.ts](packages/core/src/db/migrations.ts): the number of migrations. Never edit a released one, add another (ADR 3)                                                      |
| Embedding model                 | [packages/core/src/search/embedder.ts](packages/core/src/search/embedder.ts): `Xenova/all-MiniLM-L6-v2`, q8, 384 dimensions, pinned to the revision `751bff37182d3f1213fa05d7196b954e230abad9` (ADR 18) |

## Commands

From the root of the repository, with Node.js 26.15.1 or newer first in `PATH`:

```sh
node -v
pnpm install --frozen-lockfile
pnpm typecheck                                  # tsc for every package, packaging and the fixture
pnpm lint                                       # oxlint, then oxfmt --check, also for Markdown
pnpm format                                     # oxfmt, writes
pnpm test                                       # all packages; stops after the first one that fails
pnpm -r --no-bail run test                      # all packages, whatever fails; what CI runs
pnpm --filter @repo-intel/core run test         # one package: core, cli, mcp, server or web
node --test packages/core/test/resolve.test.ts  # one file
pnpm build                                      # the page, then the npm package in dist/npm
pnpm test:package                               # pnpm build, then installs the package and runs it
pnpm e2e                                        # the page in Chromium, Firefox and WebKit
pnpm audit                                      # known vulnerabilities; needs the network
node packages/cli/src/index.ts index --repo <path>
```

To work on the page, run these in two terminals. The second one listens on `http://127.0.0.1:5173` and passes `/api` on to port 4783 (ADR 34):

```sh
node packages/cli/src/index.ts serve --repo <path>
pnpm --filter @repo-intel/web run dev
```

- **Before a handoff:** `pnpm typecheck`, `pnpm lint` and the tests of what you changed; for a larger change, all tests. After a change of the page also `pnpm e2e`, which is not a part of `pnpm test`. After a change in `packaging/`, a manifest or the imports between packages also `pnpm test:package`.
- **Browsers** have to be installed once: `pnpm --filter @repo-intel/web exec playwright install chromium firefox webkit`.
- **The real model** is used by one test, and only with `REPO_INTEL_REAL_EMBEDDINGS=1`. All others use a made-up embedder and no network.
- **Skipped tests** say why: signals do not run on Windows, and the check that no link is followed out of a repository needs Windows, or Linux with `strace` (ADR 37).
- **The published package** is installed with `--ignore-scripts`, for example `npm install --global --ignore-scripts @laden-st/repo-intel`. `allowBuilds` protects only this repository. Without the option, a script of `onnxruntime-node` downloads CUDA libraries on Linux.
- **The pre-commit hook** ([.githooks/pre-commit](.githooks/pre-commit), set up by `pnpm install`) runs `oxlint` and `oxfmt --check` on the working tree, **not on the index of git**. If only a part of a file is staged, it says nothing about what is committed (ADR 46). Do not go around it with `--no-verify`.

## Code style

- TypeScript that Node.js can strip: no `enum`, no `namespace`, no parameter properties. Relative imports have the extension `.ts`, and types come with a separate `import type` (ADR 45).
- All public outputs have a Zod schema in [packages/core/src/contracts.ts](packages/core/src/contracts.ts).
- Stored paths use `/` on every system.
- No error is swallowed. If `sqlite-vec` cannot be loaded, `vectorMode` is `unavailable`, with the reason.
- Small changes, no speculative abstractions. A decision that is not obvious gets an ADR: decision, why, rejected alternatives, trade-off.

## Invariants

**The code that is indexed is hostile input,** and so are its paths, links, configuration, `.git` and a `.repo-intel` that came with it. None of the rules below may be weakened to make a test pass or a feature easier.

### Files and paths (`packages/core/src/fs`)

- [policy.ts](packages/core/src/fs/policy.ts): the deny list (`.env*`, keys, `node_modules`, `dist`, `.git`, `.repo-intel`, binary and minified files, and more). Nothing overrides it, and `.gitignore` can only add to it (ADR 7). Declaration files are not indexed (ADR 9).
- [paths.ts](packages/core/src/fs/paths.ts): every path from a user, a client or the repository goes through `resolveInRepo()`, which checks it before and after `realpath`. Links are read, never followed blindly: on Windows, one look at `//server/share` sends the credentials of the user there (ADR 6).
- [config.ts](packages/core/src/fs/config.ts): `repo-intel.json` can only leave out more files. A mistake in it stops the scan (ADR 42).

### Imports (`packages/core/src/ast`)

- [resolve.ts](packages/core/src/ast/resolve.ts): `oxc-resolver` opens files before its answer can be refused, so everything that could lead it outside is checked first (ADR 11). `isConfined()` reads all that `extends` and `references` lead to. `isSafeConfig()` follows a package in `extends`, knows directories by their real path, and refuses one that comes back under a second name.
- The limits in there (targets, keys, paths, links) keep a small file from holding up the scan. Do not raise or remove one without a test for the hostile case.
- After an upgrade of `oxc-resolver`, the tests with the named pipe and with `strace` decide, not the changelog.
- [workspace.ts](packages/core/src/ast/workspace.ts): imports between packages of a monorepo lead to their sources, installed and built or not (ADR 35). The import targets are resolved again when the tree changes (ADR 12).
- A change in what is extracted, resolved or cut into chunks needs a new `INDEXER_VERSION`.

### Scan and database

- [scan/isolated.ts](packages/core/src/scan/isolated.ts) and [scan/child.ts](packages/core/src/scan/child.ts): the parser can end its process, so a scan runs in a child process. A file that crashes it or takes 60 s is marked and left out (ADR 23). Use `updateIndex()`, never `scanRepo()`, for code that is not trusted (ADR 25).
- [db/lock.ts](packages/core/src/db/lock.ts): one update of an index at a time, for `index`, `watch` and `POST /api/reindex` (ADR 44).
- [db/location.ts](packages/core/src/db/location.ts) and [db/open.ts](packages/core/src/db/open.ts): only an update writes. Everything else opens the index with `readOnly` and `trusted_schema = OFF`, and links in its place are refused (ADR 24).
- [db/sqlite.ts](packages/core/src/db/sqlite.ts) is the only import of `node:sqlite` (ADR 2). Vectors are bound through their own view of the buffer (ADR 8).
- [git/snapshot.ts](packages/core/src/git/snapshot.ts): git runs in a directory of its own with our configuration, and sees only the objects of the repository, because its settings can start programs (ADR 43). Never run git in a repository that is analyzed.

### HTTP server (`packages/server`)

- It listens on `127.0.0.1` only, by default on port 4783 (ADR 36), and has **no login**: every program on the machine can use it. There is no option for another address, and none should come.
- Every route checks `Host`, and `Origin` if there is one. There is no wildcard for CORS. Answers carry a Content-Security-Policy, `nosniff` and `no-store` (ADR 30).
- The page is served from a fixed list of files in [packages/server/src/ui.ts](packages/server/src/ui.ts) (ADR 39).

### MCP (`packages/mcp`)

- Six tools, and all of them only read: `search_code`, `find_symbol`, `trace_dependencies`, `resolve_export`, `find_cycles` and `explain_with_llm`. None updates the index or downloads the model (ADR 27).
- A resource over 1,000,000 characters (`MAX_RESOURCE_CHARS`) is refused and not cut: a part of a graph gives wrong answers.
- With stdio, only the protocol may write to `stdout`.
- `explain_with_llm` is the only tool that sends code away, and only if `REPO_INTEL_LLM_API_KEY`, `REPO_INTEL_LLM_BASE_URL` and `REPO_INTEL_LLM_MODEL` are all set; none has a default. At most 30 pieces and 40,000 characters, fenced with a random tag. Redirects are refused, every citation is checked against the index, and the key never gets into an answer or a log (ADR 28).

### Web UI (`packages/web`)

- Solid 2 with async memos under `<Loading>` and `<Errored>` (ADR 32). Before you write a component, read `packages/web/node_modules/solid-js/CHEATSHEET.md`.
- Text from the repository is shown with `<Untrusted>` from [parts.tsx](packages/web/src/components/parts.tsx), always as a text node.
- [source.test.ts](packages/web/test/source.test.ts) refuses these anywhere in `src`: `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `createContextualFragment`, `srcdoc`, `eval(`, `new Function`, and the attributes `href=`, `src=` and `action=`. It also holds the two entry points of `core`.
- In a browser, `contracts.ts` sets `jitless: true` for Zod, because its `new Function()` would violate the policy of the page (ADR 31).
- `Type-only imports` is off by default **in the page only**. The API, the commands and MCP keep their own defaults (ADR 47).
- With more than 100 indexed files, the page begins with `Start here` and not with the graph. A file opened from there is shown with what is within 1 import of it (ADR 47).
- The examples in Search are looked for when the view is first opened, with `limit=1&ftsOnly=true`, so that they never load the model (ADR 47).

### Package and release

- The root and `packages/*` stay at `private: true` and `0.0.0`. None of them is published.
- [packaging/build.ts](packaging/build.ts) writes the manifest that is published, without `private`, with `VERSION` and with the exact versions of the dependencies that are installed here (ADR 38). It fails on a library in the page whose license nobody has looked at.
- [publish.yml](.github/workflows/publish.yml) runs for a tag `vX.Y.Z` on a commit of `main`. It tests, stages the package on npm with OIDC and without a token, and drafts the release on GitHub with `--draft`. **Only the owner makes either of them public** (ADR 48). npm trusts the workflow by its file name, so do not rename it.
- The workflow takes the release notes from [CHANGELOG.md](CHANGELOG.md) and stops if something is missing:
  - a section `## [X.Y.Z] - <date>` that is not empty. The date is the day of the release in UTC, which nothing checks;
  - a line that is exactly `[X.Y.Z]: https://github.com/laden-st/repo-intel/releases/tag/vX.Y.Z`;
  - `VERSION` equal to the tag without the `v`.
- A new version also changes the version in `README.md` and in both guides. Look for the old one with `git grep`.
- Actions are pinned by commit, with the release in a comment.

## Documentation

- Docs are a part of every change, and belong in the same commit. Look for old names with `git grep` in `*.md`. New, moved and removed files go into the repository map of `README.md`.
- **Both guides have the same structure.** [docs/GUIDE.md](docs/GUIDE.md) and [docs/GUIDE.ru.md](docs/GUIDE.ru.md) match section by section. Nine counters have to be equal: lines, headings, bullets, numbered items, table rows, quotes, code fences, local links and URLs. In code blocks, only comments are translated.
- **Keep the anchors.** Other files link to headings, above all `CHANGELOG.md` to `docs/GUIDE.md#what-has-not-been-tested`, and released notes cannot be changed by a commit. If you rename a heading, look for links to it first.
- Say what was checked, where and with which version, and what was not. Do not turn "not tried" into "works".

## Repository hygiene and safety

- **Never in git, docs or fixtures:** secrets, tokens, real `.env` files, databases, private or work email addresses, and paths or names of someone's own machine. The `.env` files in `fixtures/` are fake, and there on purpose.
- **Not committed either:** `dist/`, `.repo-intel/`, and rules for an agent that belong to one person, such as a local `CLAUDE.md`. All of them are in [.gitignore](.gitignore).
- **Ask the owner first,** each time and for each step: commit, push, tag, release, publication, a rewrite of history, a change of dependencies, the schema, the lockfile or the workflows.
- **Do not weaken a test or an invariant** to get a green run. Find the cause, or report it as open.
- Network paths are tested with a local named pipe, never with a real host.
- Do not discard changes that you did not make.
- In a report, separate what you ran from what you assume.

## Known flaky tests and things to watch

Details and history are in [docs/PROGRESS.md](docs/PROGRESS.md#open-risks). A failure listed here still has to be looked at, since it can also be a real one.

| Where                                                               | What can happen                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core/test/isolated.test.ts`                               | Fixed on 2027-01-02: "a journal that cannot be read" gave a process 0.3 s to start, which was too short if all packages were tested at once. Now it waits for the process. If it fails again, look for a real cause                                                                                                                                               |
| `signals.test.ts` in `packages/cli/test` and `packages/server/test` | On a fast macOS runner, the scan of 1,500 files could be over before the signal came. Since 2027-01-02, `packages/core/test/hold.ts` holds the scan until then. That passed on Linux in WSL; CI on Linux and macOS has not run it yet                                                                                                                             |
| `packages/core/test/watch.test.ts`                                  | `rest()` takes 1.2 s of silence for the end of an update. On a busy machine that can be wrong: "1 updates too many"                                                                                                                                                                                                                                               |
| `packages/cli/test/crash.test.ts:50`                                | Once, the parser ended with `0xC0000005` instead of `0xC00000FD` on Windows. The cause is not known. Do not allow the second code                                                                                                                                                                                                                                 |
| `pnpm e2e`, Firefox on Linux                                        | `page.goto` hung in 3 of 208 scenarios with `serve --ui` in CI, up to `8d79a49`. In the last case the server had answered everything with 200, but the events of the navigation never came. The probable cause is [microsoft/playwright#42731](https://github.com/microsoft/playwright/issues/42731), fixed in Playwright 1.64.0; `playwright` is not updated yet |
| CI, `macos-latest` (arm64)                                          | GitHub sometimes has no machine and cancels the check after 15 minutes in the queue. That says nothing about the code                                                                                                                                                                                                                                             |
