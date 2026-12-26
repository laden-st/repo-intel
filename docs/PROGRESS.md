# Progress

Where the work stands, so that any session can go on from here. Decisions belong in
[DECISIONS.md](DECISIONS.md); this file is only about what is done, what is next and what is not known.

**Now:** M0 is done and waits for the owner's yes to commit (2026-12-26). Nothing is committed. **Next step:** M1, in a
new session, after the questions marked "before M1" below.

## Rules for every milestone

- No `git commit`, `push`, `reset --hard` or `checkout --`. The owner allows each commit at a checkpoint.
- Node 26.15.1 through `PATH`, never `nvm use`. Tests are `node:test`.
- The deny list in `fs/policy.ts` is never weakened. `MAX_RESOURCE_CHARS`, the schema, the versions of
  dependencies and the lockfile change only after the owner agreed.
- Network paths are tested with a local named pipe (`openPipe()`), never with a real host.
- Subagents only read: exploration, and a fresh review with two rounds at most. They do not edit code.
- The tests for a change are run once, the full suite once at the end of a milestone. No benchmarks and no comparisons of
  old and new unless the owner asks.
- A milestone ends with: `pnpm typecheck`, `pnpm lint`, `pnpm test`, its own evidence, the docs, an update of
  this file with what is weak and what could not be checked, and a handoff as described in `CLAUDE.md`.

## M0: done

Slice 7D-1 with its fixes, and small debts, on top of `742385b`. No remote.

| Check                              | Result                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`, `pnpm lint`      | exit 0                                                                                                      |
| Tests: core, cli, mcp, server, web | 211 + 20 + 19 + 23 + 16 = 289 pass, 0 fail, 3 skipped                                                       |
| Skipped                            | the real embedding model (opt-in); `SIGTERM` of `repo-intel-mcp` (Windows); a drive as a name (not Windows) |

**Changed files:** in `packages/core/src` `ast/resolve.ts`, `ast/package-entry.ts`, `ast/indexer.ts`, `db/location.ts` and
`scan/journal.ts`; in `packages/core/test` `resolve`, `workspace` and `parse`; `packages/cli/test/index.test.ts`; `README.md`;
ADR 10, 11 and 24; this file. `CLAUDE.md` was changed by the owner.

What was open to a hostile repository and is closed now. Each has a test that failed before, with visits to a local pipe
or a file outside that the resolver found:

- Specifiers that start with a dot but are no paths (`.x`, `.../a`) reached `paths` and `baseUrl` unchecked. The fix that
  the review of 7D-1 suggested would have let absolute specifiers through instead.
- `extends: ".x/base.json"` was taken for a package by the check and for a path by the resolver.
- On Windows, `extends: "./b.json."` was a missing file for the check, while the resolver opened `b.json`.
- `\0#` in a specifier; `main` resolved with the options of another project; `..` put together by the `*` of `imports`.
- If `.repo-intel/.gitignore` was a link to nothing, `index` created the file it names, also outside of the repository.
- A million `*` in `imports` and a long specifier ended the process after about 45 s.

Also: `INDEXER_VERSION` is `"4"`. An index of version 3 kept a target that is wrong now, and with version 4 it did not.
Equal keys in a `tsconfig.json` are no hole, since the resolver refuses them; a test holds that. Aliases that have nothing to
do with an entry leading outside work again, and so does `references: [{ "path": ".." }]`.

**Weak spots**

- The checks in `resolve.ts` have to foresee what `oxc-resolver` does with a name. Both rounds of review found ways around
  them, so there may be more. M1 should first look for a way to give the resolver less to decide.
- The fixes after the second round (names that Windows changes, devices, `/x` without a drive) have tests, but nobody else
  has looked at them.
- Not tried: whether `exports` of a package in `node_modules` can end the process like `imports` could. The scan runs in a
  process of its own, so it would cost files and time, not the index.
- The two tests for `imports` with slashes also pass without our check, because the resolver refuses these itself.
- The tests with a drive (`x/C:/y`) prove less if the current directory is on the drive of the temporary directory.

**Not verified:** anything on Linux or macOS. One test runs only there and has never been run: that `C:/x` and `\x` are not
looked for in `node_modules`.

## What the planning phase found

Tried with throwaway repositories outside of this one, `oxc-resolver` 11.25.1 and a local named pipe. What M0 settled is left
out; the numbers are those of Checkpoint 0.

1. **Links to the outside are followed before they are refused**, as ADR 6 and 11 say. One import of such a link
   visits the pipe twice: from the resolver and from `resolveInRepo()`. `lstat()` and `readlink()` on the link itself
   do not visit it. The resolver options `symlinks: false` and `restrictions` do not help.
   - `resolveInRepo()` can be closed without a rewrite: follow the path part by part with `lstat` and `readlink`, and
     check each target before touching it. The prototype had 0 visits; it costs about 150 µs per call on top of 164 µs,
     without a cache for directories.
   - The resolver looks at files on its own (extensions, `index.*`, `node_modules`), so it needs a check in front.
     Whether links deep inside of `node_modules` can be covered is open: M1 starts with that question.
2. **The TypeScript 7 that is installed can build the packages:** `tsc` with `rewriteRelativeImportExtensions` emitted
   core without an error, so no build tool is needed. The other packages need an explicit `rootDir`. Not rewritten are
   `new URL("child.ts")` in `scan/isolated.ts` and the import of `../package.json` in mcp and server. Careful: with a
   wrong `rootDir`, `tsc` wrote its output next to the sources, in spite of `--outDir`. It happened in this phase, and
   those 104 files were removed.
3. **More can be checked on this machine than assumed.** WSL2 with Ubuntu is installed (stopped, not looked into), and
   the browsers of Playwright 1.63.0 are in the cache: Chromium 1243, Firefox 1543, WebKit 2359. Edge is installed too.
4. **CI cannot run yet:** the repository has no remote, and `actionlint` is not installed.
5. **There is no `LICENSE` file,** which matters before anything is published.

## Milestones

| Milestone                       | Goal                                                          | Done when                                                                                                         |
| ------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **M0** Close 7D-1 (done)        | The findings on 7D-1, small debts                             | 0 visits to the pipe for all dotted specifiers; no file outside; docs true                                        |
| **M1** Links (7D-2), port       | No link of a repository leads to the outside, not even a look | 0 visits for every link scenario, or the rest is listed in ADR 11; scans at most 15 % slower                      |
| **M2** CI and end-to-end tests  | What was never run is run                                     | Signals pass on Linux; the page works in three browsers; the workflow is ready                                    |
| **M3** One program, and a build | `repo-intel serve --ui` and `mcp`, installable                | The packed tarball works in an empty directory: index, search, serve, mcp                                         |
| **M4** Features                 | `jsconfig`, CommonJS, k-hop, watch, git diff, configuration   | Each feature has tests and a run on a real repository                                                             |
| **M5** Acceptance               | Everything together                                           | All scenarios (CLI, HTTP, MCP, browser) pass on Windows and Linux; what is not verified is listed for the release |

### M1: links that lead outside, and the port

- **Files:** `core/src/fs/paths.ts`, `core/src/ast/resolve.ts`, tests; for the port `server/src/args.ts`,
  `web/vite.config.ts`, `web/src/lib/errors.ts`, one test, `README.md`. ADR 6 and 11, a new one for the port.
- **Work:** first a spike of limited size: how much the resolver can be kept from deciding by itself, which of its
  lookups can meet a link, and what changes if bare imports no longer go through `node_modules` (they end as `external` unless the package is one of the workspace, which
  ADR 35 handles). Then `resolveInRepo()` and the places that call `realpathSync.native()` themselves; then a check in
  front of the resolver, with a cache for each scan.
- **Evidence:** pipe counts for a link as file, as directory, in the middle of a path, behind `paths`, `imports`, `main`
  and in `node_modules`; resolved imports before and after on this repository and, if allowed, on hono, vite, trpc and
  typescript-eslint; scan times before and after.
- **Risks:** links inside of the repository (pnpm) have to keep working; speed; a link that is swapped between check and
  use stays possible (ADR 6).
- **Off limits:** another resolver, a patch of `oxc-resolver`.
- **Agents:** one that only reads and explores the lookups of the resolver, one fresh security review.

### M2: CI and end-to-end tests

- **Files:** `.github/workflows/ci.yml`, `mcp/test/`, `cli/test/`, `server/test/`, `web/e2e/`, `package.json`.
- **New dependency:** `playwright` 1.63.0 as a dev dependency of `web`, as a library under `node:test`. Its own test
  runner is not needed, and its browsers are on this machine already.
- **CI:** Windows, Linux and macOS with Node 26.15.1; `pnpm install --frozen-lockfile`, checks, build, `pnpm audit`,
  Playwright on Linux. Read-only token, actions pinned by hash.
- **Language model:** `explain_with_llm` through the real `fetch` against a server on `127.0.0.1`: good answer, HTTP 500,
  redirect, timeout, too large; the key never appears in an error.
- **Signals:** there are tests for `SIGTERM` of both servers, but none sends a signal to `index`. To add: `SIGINT` and
  `SIGTERM` to `index` (130, no process left behind, the next run goes on), `SIGINT` to the servers, a second signal.
  On Windows they are skipped with a reason.
- **Browser:** graph drawn by the ELK worker, filter, inspector, search, symbols, citation, reindex; a hostile repository
  (`<img onerror>`, direction marks) shown as text; no CSP violation, and an injected script does not run.
- **Risks:** tests that depend on time (the 3 s limit is measured on Linux first); a canvas can only be checked by its
  pixels and through the list of files next to it.
- **Agents:** one fresh review.

### M3: one program, and a build

- **Files:** `cli/src/{args,run}.ts`, `cli/src/commands/`, `server/src/{app,security,serve}.ts`, a build script,
  `THIRD_PARTY_NOTICES`, ADR 1, 32, 33 and 34.
- **Work:** `serve` and `mcp` as commands, loaded only when used, so that `search` starts as fast as today. `--ui` serves
  the files of the built page from a fixed list, not from a path in the request, with a policy of its own; the API keeps
  `default-src 'none'`. The build is `tsc` plus the page of Vite, into one package. The license of `elkjs` and a link
  to its source go along.
- **Also here, because they concern a program that runs for long:** the synchronous search (measure 20 parallel requests,
  then decide); left over `repo-intel-scan-*` directories; what `index` says about the time that embeddings will take.
- **Evidence:** `pnpm pack`, installed into an empty directory outside of the repository; the tests of `Host` and `Origin`
  also for the page; the browser tests of M2 against `serve --ui`.
- **Risks:** Node does not strip types in `node_modules`, so a forgotten `.ts` shows only after the installation.
- **Agents:** one fresh security review.

### M4: features

Two checkpoints, because a commit with six features cannot be reviewed.

- **M4a, the index:** `jsconfig.json`, `module.exports` and `exports.x` in CommonJS, k-hop focus in the graph, limits for
  drawing that count imports as well and files that are not indexed separately. One change of `INDEXER_VERSION` for all.
- **M4b, the workflow:** `watch`, impact of a `git diff`, an optional configuration file.
- **Risks:** `watch` must not react to `.repo-intel` nor run next to a reindex. `git` in a repository that is not
  trusted can start programs through its configuration (`core.fsmonitor`, `diff.external`), which has to be switched off
  for each call. The configuration can only leave out more files: it never touches the deny list, the network or the
  language model.
- **Agents:** one fresh review for each checkpoint.

### M5: acceptance

All scenarios on Windows and Linux, monorepos that are installed and built (npm, yarn, bun, pnpm, made by ourselves),
a last pass over README and ADRs, the list of what is not verified. A fresh reviewer goes through README from the first
command on. No agents otherwise.

## Versions, schema and limits

| Item                 | Plan                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `INDEXER_VERSION`    | `"4"` since M0, `"5"` in M4a. M1 bumps it only if the spike changes targets                |
| Schema               | Stays at version 3. Nothing planned needs a column: CommonJS exports fit into `exports`    |
| Port 4317            | Changes in M1, if the owner agrees: it is the standard port of OTLP over gRPC              |
| `MAX_FILE_BYTES`     | Stays at 2 MiB. No finding speaks against it, and the 60 s limit for a file is tuned to it |
| `MAX_RESOURCE_CHARS` | Stays at 1,000,000 on purpose                                                              |
| Dependencies         | `playwright` in M2. Nothing else                                                           |

## Where things can be checked

| Here, on Windows 10                                         | Here, in WSL2 (if allowed)             | Only in GitHub Actions or by hand              |
| ----------------------------------------------------------- | -------------------------------------- | ---------------------------------------------- |
| All checks; pipes and links; CLI, HTTP and MCP as processes | `SIGINT`, `SIGTERM`, exit codes        | macOS                                          |
| Chromium, Edge, Firefox and Playwright's WebKit             | File names that differ only in case    | Safari itself; the workflow file               |
| `explain_with_llm` against a local server                   | `\` as an ordinary character of a name | A real language model, with a key of the owner |
| The package, installed from its tarball                     | The package on Linux                   | A screen reader                                |

## Decisions of the owner

| Needed    | Question                                                                                             | Recommendation                                                          |
| --------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| before M1 | One measurement of scan times and one comparison of import targets in M1? `CLAUDE.md` asks for a yes | Yes: they are the evidence that links inside of a repository still work |
| before M1 | Another default port?                                                                                | Yes. The number is to be checked against the IANA list                  |
| before M1 | Shallow clones of four public monorepos from GitHub, outside of this repository?                     | Yes, without installing anything in them                                |
| before M2 | `playwright` 1.63.0 as a dev dependency?                                                             | Yes                                                                     |
| before M2 | Use WSL2, with Node 26.15.1 in a directory of its own?                                               | Yes, otherwise signals stay untested until CI runs                      |
| before M2 | Will there be a GitHub remote?                                                                       | Without one, the workflow stays untested                                |
| before M3 | One published package or several? Its name, and the license of the project?                          | One package; name and license are for the owner to choose               |
| before M4 | Which features first, and are all six wanted?                                                        | M4a, then M4b                                                           |

## Open risks

- The figures from earlier sessions (1,819 restored links, 156 of 365 files, 22 minutes of embedding, 1 s for 20
  searches) were not measured again: the monorepos are not on this machine where it was searched for them.
- `oxc-resolver` is trusted in the points that were tried with 11.25.1. After an upgrade, the tests with the pipe
  decide.
- The page has not run in a browser under a test yet.
