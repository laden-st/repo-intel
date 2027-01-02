# Progress

Where the work stands, so that any session can go on from here. Decisions belong in
[DECISIONS.md](DECISIONS.md); this file is only about what is done, what is next and what is not known.

**Now:** all milestones are done: M0 (`4dcb31e`, `978472c`), M1 (`1e618d4`, `b1068f8`), M2 (`9dab3cb`, `4d314da`), M3 (`b2972ed`), M4a (`f38af77`), M4b (`cf3734f`)
and M5, the acceptance (`3758c2e`, 2026-12-27). After them came the order of imports (`bd0837d`), more lint rules (`aa7504e`, ADR 45), `--version` (`fe3f744`), and on top of that `oxlint` and `oxfmt`
before every commit (ADR 46) and the name `@laden-st/repo-intel` with the metadata of the package (ADR 38). Version 0.1.0 was released on 2026-12-28, 0.2.0 on 2026-12-29, and 0.2.1 on 2027-01-01. What has not been checked is in [Before a release](#before-a-release).

**Released:** 0.2.1, on 2027-01-01, from `aeb7dbc` with the tag `v0.2.1` (tag object `a989afc`): on [GitHub](https://github.com/laden-st/repo-intel/releases/tag/v0.2.1), where it is the latest release, and on
[npm](https://www.npmjs.com/package/@laden-st/repo-intel), where `latest` is `0.2.1`. `publish.yml` staged it, and the owner approved it. It brings two of the [six small debts](#the-six-debts-after-020) that were looked at after 0.2.0: a package in `extends` can no longer hold up the scan (ADR 11), with `INDEXER_VERSION` `"9"`,
and the second test in `crash.test.ts` prints its exit codes. What was done is in [To publish 0.2.1](#to-publish-021).

**In work:** the reliability work of 2027-01-02. Step A is pushed as `d41c65e`: `finish()` in `indexer.ts` keeps the list of broken configurations right after an update, see [below](#the-six-debts-after-020). It is not in 0.2.1. [Step B](#step-b-of-the-reliability-work) makes three groups of tests independent of the speed of the machine. It is prepared locally and not committed. `AGENTS.md` and the docs after the release are pushed as `3aecdcc` (2027-01-01). After that, 0.2.1 from the registry was checked on Windows 10 (phase 3a) and on Ubuntu and macOS (phase 3b), see [below](#what-was-tried-by-hand), and no bug was found. The docs pass of 2027-01-02
brought the results into this file, both guides and `AGENTS.md`, and is pushed as `8d79a49`.

The repository is public since 2026-12-27: <https://github.com/laden-st/repo-intel>. CI runs there. For `d41c65e` (2027-01-02), all five checks of `ci.yml` passed at the first attempt, see [What CI has shown](#what-ci-has-shown).

**Released before,** on GitHub and on npm: 0.2.0, on 2026-12-29, from `14b98d3` with the tag `v0.2.0`, see [To publish 0.2.0](#to-publish-020), and 0.1.0, on 2026-12-28, from `d39408c` with the tag `v0.1.0`, see [To publish 0.1.0](#to-publish-010).

The documentation is on GitHub since `912dc83` (2026-12-28): `README.md` is a short overview with the parts for developers, `docs/GUIDE.md` is the user guide in English, and `docs/GUIDE.ru.md` is the same guide in Russian, section by section, so a change in one belongs in the other too.

## Rules for every milestone

- No `git commit`, `push`, `reset --hard` or `checkout --`. The owner allows each commit at a checkpoint.
- Node 26.15.1 through `PATH`, never `nvm use`. Tests are `node:test`.
- The deny list in `fs/policy.ts` is never weakened. `MAX_RESOURCE_CHARS`, the schema, the versions of
  dependencies and the lockfile change only after the owner agreed.
- Network paths are tested with a local named pipe (`openPipe()`), never with a real host. For Linux, `links.test.ts` does the
  same with `strace`.
- Subagents only read: exploration, and a fresh review with two rounds at most. They do not edit code.
- The tests for a change are run once, the full suite once at the end of a milestone. No benchmarks and no comparisons of
  old and new unless the owner asks.
- A milestone ends with: `pnpm typecheck`, `pnpm lint`, `pnpm test`, its own evidence, the docs, an update of
  this file with what is weak and what could not be checked, and a handoff for the next session.

## M0: done

Slice 7D-1 with its fixes, and small debts, on top of `acfce25`. No remote.

| Check                              | Result                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`, `pnpm lint`      | exit 0                                                                                                      |
| Tests: core, cli, mcp, server, web | 211 + 20 + 19 + 23 + 16 = 289 pass, 0 fail, 3 skipped                                                       |
| Skipped                            | the real embedding model (opt-in); `SIGTERM` of `repo-intel-mcp` (Windows); a drive as a name (not Windows) |

**Changed files:** in `packages/core/src` `ast/resolve.ts`, `ast/package-entry.ts`, `ast/indexer.ts`, `db/location.ts` and
`scan/journal.ts`; in `packages/core/test` `resolve`, `workspace` and `parse`; `packages/cli/test/index.test.ts`; `README.md`;
ADR 10, 11 and 24; this file.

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
  them, so there may be more. M1 gave the resolver less to decide, and found more of them.
- The fixes after the second round (names that Windows changes, devices, `/x` without a drive) have tests, but nobody else
  has looked at them.
- Not tried: whether `exports` of a package in `node_modules` can end the process like `imports` could. The scan runs in a
  process of its own, so it would cost files and time, not the index.
- The two tests for `imports` with slashes also pass without our check, because the resolver refuses these itself.
- The tests with a drive (`x/C:/y`) prove less if the current directory is on the drive of the temporary directory.

**Not verified:** anything on macOS. What was open for Linux was run in M2.

## M1: done

On top of `bdfa960`, committed as `1e618d4` (links) and `b1068f8` (port). No remote.

| Check                              | Result                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`, `pnpm lint`      | exit 0, one run at the end                                                                                  |
| Tests: core, cli, mcp, server, web | 222 + 20 + 19 + 23 + 16 = 300 pass, 0 fail, 3 skipped                                                       |
| Skipped                            | the real embedding model (opt-in); `SIGTERM` of `repo-intel-mcp` (Windows); a drive as a name (not Windows) |

**Changed files, links:** in `packages/core/src` `fs/paths.ts`, `ast/lookups.ts` (new), `ast/resolve.ts` and `ast/indexer.ts`
(`INDEXER_VERSION` `"5"`); in `packages/core/test` `helpers`, `paths` and `resolve`; `README.md`; ADR 6 and 11; this file.
**Port:** `packages/server/src/args.ts` and its test `security`, `packages/web/vite.config.ts`, `packages/web/src/lib/errors.ts`,
three lines of `README.md`, ADR 36.

**What is closed now**

- A link in a repository is read, and its target checked, before anything touches it: for path inputs, for imports, and for all that
  `tsconfig.json` and `package.json` name. Of 74 kinds of links, the code before followed 68 to a local pipe, now none.
- The resolver searches `node_modules` only while it loads a package in `extends`. This answers the question about links deep in
  `node_modules`: a copy is never opened for an import.
- `extends: "pkg/CON.json"`, which was left over from M0.
- On Windows, a relative link behind a junction starts from the junction. Its text can look harmless and lead outside.
- Both reviews found holes that are older than M1 and need no link at all: `main` in a subdirectory of a package in `extends`, and
  `__proto__` or half of a surrogate pair as a specifier. The others were names that the resolver cuts in another way
  (`a/b`, `@/x`, `@s//x`, `x?y`, `x#y`), and `<root>.ts` next to the root.
- They also found what M1 itself had made slow or endless: many `rootDirs`, links to the own directory, chains of links, a
  `tsconfig.json` that comes back to itself, tens of thousands of keys. There are limits now (ADR 11).

**One comparison and one measurement,** old code against new, each a scan into an empty index in memory, in turns, the median of
three. The clones are of 2026-12-26, with nothing installed in them, and are deleted again.

| Repository        | Files | Imports | Targets that changed | Seconds before (range) | Seconds after (range) | Change  |
| ----------------- | ----- | ------- | -------------------- | ---------------------- | --------------------- | ------- |
| repo-intel        | 147   | 635     | 0                    | 0.71 (0.65-0.75)       | 0.70 (0.68-0.73)      | -2.1 %  |
| hono              | 428   | 1453    | 0                    | 2.19 (2.14-2.48)       | 2.26 (2.22-2.70)      | +3.1 %  |
| trpc              | 1329  | 5854    | 0                    | 5.09 (4.96-5.82)       | 5.90 (5.50-6.43)      | +15.7 % |
| vite              | 1735  | 4399    | 0                    | 4.84 (4.79-4.91)       | 5.45 (5.37-5.49)      | +12.6 % |
| typescript-eslint | 2966  | 6471    | 0                    | 8.11 (7.97-8.22)       | 8.80 (8.40-8.90)      | +8.5 %  |

No import target changed. In this repository the links that pnpm makes were in use. The goal was 15 % at most: trpc is just above
it, and its runs differ by more than that. Only two checks for hostile files were added after the measurement.

**Weak spots**

- The checks still have to foresee what `oxc-resolver` does with a string. Each review found ways around them, and **nobody has
  looked at the fixes after the second one**. More of the same kind may be left. After an upgrade of the resolver, the
  tests with the pipe decide.
- Something that is swapped between check and use is not noticed (ADR 6): a link in place of a file that was checked, for
  `resolveInRepo()`, for the scan and for the resolver. The time between is short for the first two. For the resolver, a
  verdict holds for the whole scan.
- What stays out of control in front of `oxc-resolver` (ADR 11): it looks for `package.json` above the root if there is none
  inside, for a package in `extends` also for `node_modules` above the root, and for an alias that names the root for
  `<root>.ts` next to it. No link and no name in the repository decides where that is.
- An import is lost that would only lead inside: through a link whose target is written in a third way (`subst`, another
  junction), next to a link to the outside with the same name and another extension, below a `package.json` that is a link to
  the outside, or with `moduleSuffixes` that do not start with a dot.
- Random repositories (295 with the final code) found nothing, but they had not found the holes of the reviews either.

**Not verified:** anything on macOS, where `openPipe()` does not exist and those tests are skipped; short names of
Windows (`LINKED~1`), which this drive does not make, so the rule for them is untested; a junction to a volume without a letter;
a repository on a network share.

## M2: done

On top of `b1068f8`, committed as `9dab3cb` and `4d314da`. No remote, so the workflow has never run.

| Check                              | Windows 10                                                                    | Linux (WSL2, Ubuntu 26.04)                                                              |
| ---------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `pnpm typecheck`, `pnpm lint`      | exit 0                                                                        | exit 0                                                                                  |
| Tests: core, cli, mcp, server, web | 222 + 20 + 24 + 23 + 16 = 305 pass, 0 fail, 23 skipped                        | 220 + 26 + 29 + 29 + 16 = 320 pass, 0 fail, 7 skipped, 1 todo                           |
| Skipped                            | 17 with signals, 5 that are only for Linux, the real embedding model (opt-in) | 6 that are only for Windows, the real embedding model; the todo is the open point below |
| `pnpm e2e`: 7 scenarios each       | Chromium, Firefox and WebKit: 21 pass                                         | not run: no browsers there                                                              |
| `pnpm build`, `pnpm audit`         | exit 0, no known vulnerability                                                | build: exit 0                                                                           |

**Changed files, product:** `packages/web/src/elk.ts`, `packages/core/src/contracts.ts` (why: see below), `packages/mcp/src/stdio.ts` (a signal while it is
already stopping ends it at once, with 130, as in the HTTP server; before, `SIGTERM` after `SIGINT` did nothing). **Tests:** in `packages/core/test`
`processes`, `links`, `link-cases`, `link-visitor` and `names` (new), `resolve` (its link cases moved to `link-cases`);
`signals` (new) in `cli` and `server`; `llm` (new) and `stdio` in `mcp`; `packages/web/e2e/` (new). **Other:**
`.github/workflows/ci.yml`, `playwright` 1.63.0 in `packages/web` and the lockfile, `README.md`, ADR 31, 32, 33 and 37, this file.

**What the first runs found**

- **Fixed: Firefox lost the tab** when the filter was changed while the first graph was arranged. The page ended the ELK worker while
  that still read its script. It took 18 of 27 tries on a busy machine, now 0 of 23. The cause seems to be in Firefox 155 itself; the page
  waits for the first answer of the worker now (ADR 33).
- **Fixed: a violation of the Content-Security-Policy at every start.** Zod tried `new Function()` (ADR 31).
- **Open, for the owner: a wrong import target on Linux.** If `src/a\b.ts` and `src/a/b.ts` both exist, an import of the first
  leads to the second: `resolveInRepo()` reads the backslash as a separator. Nothing leaves the repository, and such names are not
  indexed. The fix belongs to `ast/resolve.ts`, which M2 was not to touch, so `names.test.ts` has it as a `todo` test.

**What is covered now**

- `explain_with_llm` with the real `fetch`, as a process and in one: good answer and citations, 500, all five redirects, no
  answer, half of an answer, more than 256 KiB (also endless and packed with gzip), a broken connection, a key that cannot be sent,
  `--offline`. The key is in no answer and no log.
- `index`: Ctrl+C, `SIGINT` and `SIGTERM`, to the command, to both processes and to the one that scans: 130, nothing left behind,
  the next run goes on. A second Ctrl+C does not wait. The same for the HTTP server with a running reindex, and for the MCP server
  while it waits for a language model.
- On Linux, none of 73 repositories with a link to the outside made the resolver, the path inputs or the scan look there, in
  about 7,600 looks that `strace` saw.
- In three browsers: the worker, filter, inspector, search, symbols, citations, reindex; `<img onerror>` and direction marks as text;
  injected scripts of six kinds do not run.

**Measured on Linux:** the limits in `policy.test.ts` stay as they are. The slowest test (two files, 3 s for each) took 0.5 s
alone, 1.1 s in the full run, and 2.8 s for both files next to two other suites. It never failed, but the last one is close.

**How WSL2 was used:** without `sudo`. Everything is in `~/repo-intel-m2` (about 1.5 GB): Node.js 26.15.1, pnpm, `strace` from the
packages of Ubuntu, and a copy of the repository. Its own DNS does not answer, so Node.js and `strace` were downloaded on Windows (checksums
verified), and pnpm asked another resolver, for that process alone. It can be deleted with `rm -rf ~/repo-intel-m2`.

**Firefox on this machine:** inside of the Claude app it does not start from `%LOCALAPPDATA%\ms-playwright`, because the app keeps that folder in a
private place. With a copy of `firefox-1543` elsewhere and `PLAYWRIGHT_BROWSERS_PATH` it does. A normal terminal may have no browsers at all.

**Weak spots**

- The fixes for the last three remarks of the second review were seen by nobody else. They are small: a test kills its program at the
  end, a sentence in `README.md`, a line of output.
- The graph is a canvas. The tests see that something of the right size is drawn, not whether it is right.
- The fix for Firefox was tried with the build of Playwright only, not with a released Firefox. Whether other browsers have a similar
  point is not known; Chromium and WebKit never failed.
- The `strace` test knows the links that are in its list, like the one with the pipe. What the resolver looks for above the root
  (`package.json`, `node_modules`, `<root>.ts`, see ADR 11) is allowed there as well.
- The signal tests need a scan that is still running 0.3 s after its start. They use 1,500 files, about 2 s here. A much faster
  machine fails with "1500 files were stored". It did in CI, and [step B](#step-b-of-the-reliability-work) changed the tests.
- After a second Ctrl+C, a `repo-intel-scan-*` directory stays in the temporary directory. Settled in M3.
- The browser tests are not a part of `pnpm test`, so they are easy to forget before a change of the page is committed.

**Not verified:** the workflow, which has never run: `playwright install --with-deps`, `strace` on the runner, and all of macOS (signals and
`pgrep` there too; only the installation for macOS was simulated). The commits of the actions were compared with their tags over the network
on 2026-12-26, so this is not left for the push; `actionlint` did not run, only a YAML parser. Also open: the page in a browser on Linux, with
a file named `<img src=x onerror=…>.ts` (the index and the command line were tried with it); Ctrl+C in a real console of
Windows; a released Firefox, and Safari; a real language model, or one behind HTTPS.

## M3: done

On top of `4d314da`. The owner chose the name `repo-intelligence` (the command stays `repo-intel`), the MIT license, and that the old entry
points go away. Version 0.1.0, `private: true`.

| Check                                  | Windows 10                                                       | Linux (WSL2, Ubuntu 26.04)                                    |
| -------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------- |
| `pnpm typecheck`, `lint`, `build`      | exit 0                                                           | exit 0                                                        |
| Tests: core, cli, mcp, server, web     | 224 + 24 + 25 + 27 + 16 = 316 pass, 0 fail, 23 skipped           | 222 + 30 + 30 + 33 + 16 = 331 pass, 0 fail, 7 skipped, 1 todo |
| Skipped                                | as in M2: signals, only for Linux, the real model                | as in M2; the todo is `src/a\b.ts`, for M4a                   |
| `pnpm test:package`: 5 tests           | pass, installed with pnpm outside of the repository              | pass                                                          |
| `npm install --ignore-scripts`         | works, 57 packages; `index` with the real model and `search` too | not run                                                       |
| Browsers: 7 scenarios, 2 ways to serve | Chromium, Firefox and WebKit: 42 pass                            | not run: no browsers there                                    |
| `pnpm audit`                           | no known vulnerability                                           |                                                               |

**What is new**

- **One program.** `repo-intel serve`, `serve --ui` and `mcp` are commands. `packages/mcp/src/stdio.ts` and
  `packages/server/src/index.ts` cannot be started any more: **the configuration of an MCP client that names the first one has to be
  changed** to `packages/cli/src/index.ts mcp`. No other command loads the HTTP server or the MCP library, which a test holds.
- **The page from a fixed list** (ADR 39): five routes, read at the start. Only `/` has a policy that allows scripts. `Host` and `Origin`
  are checked for it too. All browser scenarios run against `serve --ui` and against `vite preview`.
- **One package** (ADR 38): `pnpm build` makes it in `dist/npm`, `pnpm test:package` installs and runs it. With `THIRD_PARTY_NOTICES`, which has the
  EPL-2.0 and the source of `elkjs`. ADR 33 said that all of `elkjs` stays a file of its own; a small part of it is in the script
  of the page, and the notices say so.
- **Synchronous search: stays.** Measured first, see ADR 26: 20 at once take 0.6 s by words and 3 to 3.5 s with vectors, for 48,093 chunks.
- **Left over `repo-intel-scan-*`** are removed by a later scan, once they are a week old (ADR 23).
- **`index`** says after 5 s how long embedding will take: "Embedded 64 of 569 chunks, about 41 s left".

**Changed files:** new are `packaging/`, `LICENSE`, `core/src/version.ts`, `core/src/scan/temporary.ts`, `server/src/{run,ui}.ts` and the
tests `core/test/temporary`, `server/test/ui`, `cli/test/programs`, `packaging/package.test.ts`. Changed: `cli/src/{args,index,output,run}.ts`,
`core/src/index.ts`, `core/src/scan/{isolated,update}.ts`, `mcp/src/{index,options,server,stdio}.ts`,
`server/src/{app,args,index,serve}.ts`, `web/vite.config.ts` and three texts in `web`, the tests that start a program, `web/e2e/`, the
manifests, the lockfile (only the links from `cli` to `mcp` and `server`), `ci.yml`, `README.md`, ADR 1, 22, 23, 26, 30, 33, 34, 36, 37, and
38 and 39, which are new. No dependency was added.

**Security review,** two rounds by one agent that only read and ran things. Nothing of high severity, and no way past the list of files, the policy
or the checks of `Host` and `Origin`. Fixed after the first round: npm would run an install script that downloads CUDA on Linux (the READMEs
ask for `--ignore-scripts` now); a scan that was halted for an hour could lose its journal (now a week); one directory that cannot be removed
stopped the cleanup of the others; notices of code inside of Cytoscape.js were missing; `mcp` no longer stopped in an orderly way when its
stdout was closed. After the second: `serve` ended with 0 if nobody could read its address (it goes on now), `mcp --help` crashed into a
closed pipe, and three sentences in `README.md`.

**Weak spots**

- An installation takes about 500 MB. The ONNX runtime comes for three systems and for browsers, and search by meaning needs only one of them.
- The fixes after the second round were seen by nobody else. They are small, and each has a test, apart from the sentences.
- Whoever forgets `--ignore-scripts` gets an error from pnpm at the end of an installation that works all the same, and from npm on Linux a
  download of CUDA. The first was seen here, the second is what its script says.
- Several scans that clean up in the same moment can log harmless `EPERM` lines on Windows.
- The dependencies of the package are pinned, those of the dependencies are not: an installation can get newer ones than the tests had.
- The page has no hashes in its names. It relies on `no-store`, and on nobody putting a cache in between.
- Whether the policy of the page in `vite preview` and in `serve --ui` is the same is given by the code, not by a test.
- The speed of the search was measured with random vectors, and with code from `node_modules` instead of a real monorepo.
- An old MCP configuration that names `packages/mcp/src/stdio.ts` ends at once with 0 and says nothing.

**Not verified:** the name `repo-intelligence` was not looked up in the registry of npm, and nothing was published. The workflow, with its new step,
has still never run. The package on macOS. A real MCP client, such as Claude Code, with the installed command, also on Windows, where `repo-intel` is a
`.cmd` file. A download of the model by the installed package: it was tried with the model that is in the cache.

## M4a: done

On top of `b2972ed`. One change of `INDEXER_VERSION`, to `"6"`. The schema, the dependencies, the port, `MAX_RESOURCE_CHARS` and the deny list are as they were.

| Check                                  | Windows 10                                                                        | Linux (WSL2, Ubuntu 26.04)                                              |
| -------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `pnpm typecheck`, `pnpm lint`          | exit 0                                                                            | exit 0                                                                  |
| Tests: core, cli, mcp, server, web     | 240 + 24 + 25 + 27 + 20 = 336 pass, 24 skipped; one of them only alone, see below | 240 + 30 + 30 + 33 + 20 = 353 pass, 0 fail, 7 skipped, no todo any more |
| Skipped                                | as in M3: signals, only for Linux, the real model                                 | only for Windows, the real model                                        |
| `pnpm test:package`: 5 tests           | pass                                                                              | pass                                                                    |
| Browsers: 8 scenarios, 2 ways to serve | Chromium, Firefox and WebKit: 48 pass                                             | not run: no browsers there                                              |
| No look outside of the repository      | 0 visits to the pipe, for both names of the configuration                         | `strace`: 12,558 looks at 114 repositories, none outside                |

In the full run on Windows, "a journal that cannot be read ends the scan" failed once: it gives a new process 0.3 s to start, and the suites of two packages ran at the same time.
Alone, all 15 tests of its file pass. Nothing in `scan/` was changed.

**What is new**

- **`jsconfig.json`** gives path aliases like `tsconfig.json`, by the same code and with the same checks (ADR 11). It counts for the tree state by its content, up to 1 MiB.
- **CommonJS** (ADR 40): `module.exports`, `exports.x` and what is required and passed on are exports, and functions that are written there are symbols.
  `resolveExportChain()` goes through them, also from and to ES modules. `export =` and `import x = require()` of TypeScript belong to it.
- **What is around a file** (ADR 41): the graph can show only what is within 1 to 4 imports of a file.
- **Limits for drawing** (ADR 33) count imports too: 300 files with 750 imports neatly, 2000 with 4000 quickly. Files that are not indexed are counted on their own, and are the
  first to be left out.
- **Names with a backslash** on Linux: an import of `a\b.ts` does not lead to `a/b.ts` any more.

**What was found on the way and is closed**

- **A network path could be opened, since before M4a:** a directory with the name `tsconfig.json`, with another `tsconfig.json` in it whose `extends` leads outside. The resolver went into the directory, and
  nobody had looked there. The first review found it.
- **One file could end the whole `index`**, since before M4a: 8000 functions in one line were nested one in the other when it was cut into chunks. The second review found it.
- Thousands of `export *` in one file made one question to `resolveExportChain()` take seconds, since every import was looked up on its own.

**Changed files:** new are `core/src/ast/commonjs.ts` and `core/test/commonjs.test.ts`. Changed: `core/src/ast/{indexer,modules,parse,resolve,symbols}.ts`, `core/src/{contracts,graph/exports,search/chunk}.ts`,
`core/src/fs/{policy,scan}.ts` (one line about `jsconfig*.json` in each), in `core/test` `link-cases`, `names`, `parse`, `resolve` and `scan`; `web/src/lib/{graph,layout}.ts`,
`web/src/components/{graph-canvas,graph-view,inspector}.tsx`, `web/test/graph`, `web/e2e/scenarios`; `README.md`, ADR 10, 11, 12, 14, 33, and 40 and 41, which are new.

**Tried on real code:** 525 installed CommonJS files were loaded and compared with what was found in them: 2046 names, none that is not there at runtime. 3720 other names were not found,
for example those that compilers write with `Object.defineProperty`, and those in wrappers such as UMD. The second review compared 900 generated ES modules and 1213 ordinary repositories with `b2972ed`: the same rows, chains and aliases.

**Weak spots**

- **Nobody else has seen the fixes after the second review.** The largest is in `commonjs.ts`: it follows objects through variables now, instead of only the name `exports`. The comparison with the
  525 files was made after it.
- What CommonJS does in a function, an `if` or with `Object.assign` is not seen (ADR 40). A name that is missing for this reason is `not-found`, which reads as if the file did not have it.
- If several declarations share a line, a chain can end at the wrong one.
- The limits for drawing come from graphs made by a program. At the upper limit the layout takes up to 15 s, in its worker, and the page stood still for up to 1.3 s.
- The graph is a canvas: that nothing is faded around a file was only looked at in a picture, not tested.
- The checks in front of `oxc-resolver` have to foresee what it opens. In every milestone that touched them, a review found a way around them.

**Not verified:** anything on macOS; the workflow, which has never run; a `jsconfig.json` of a real project; the page with a real repository near the upper limits.

## M4b: done

On top of `f38af77`, committed as `cf3734f`. The schema, the dependencies, the port, `MAX_RESOURCE_CHARS` and the deny list are as they were.
**`INDEXER_VERSION` went from `"6"` to `"7"`,** only because of the fixes in `commonjs.ts` below: the next `index` parses every file once, and keeps the embeddings.

| Check                                  | Windows 10                                                        | Linux (WSL2, Ubuntu 26.04)                                                                       |
| -------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `pnpm typecheck`, `pnpm lint`          | exit 0                                                            | exit 0                                                                                           |
| Tests: core, cli, mcp, server, web     | 290 + 29 + 25 + 28 + 20 = 392 pass, 0 fail, 36 skipped            | 291 + 43 + 30 + 34 + 20 = 418 pass, 0 fail, 10 skipped; one of them at the second try, see below |
| Skipped                                | signals, modes of files and other things of Linux, the real model | only for Windows, the real model                                                                 |
| `pnpm test:package`: 5 tests           | pass                                                              | pass                                                                                             |
| Browsers: 8 scenarios, 2 ways to serve | Chromium, Firefox and WebKit: 48 pass                             | not run: no browsers there                                                                       |

All suites ran one after the other.

In the full run on Linux, "nobody has to read what serve and mcp print" failed. It closed the server's stderr and then expected an answer, and under load the server had not written all of it yet: 28 of 40 failed when many ran at once, and 0 of 40
since the test reads to the end. Afterwards the suite of the command line ran once more. The cause is older than M4b, see the weak spots.

**What is new**

- **`repo-intel watch`** (ADR 44): `index`, and again after every change until Ctrl+C. What the system reports only starts an update; the scan always looks at everything. It does not react to `.repo-intel`, to what is ignored or
  to its own files.
- **One update at a time** (ADR 44): `index`, `watch` and `POST /api/reindex` share a lock, which the system gives back when a process ends. `index` fails if another program has it, the server answers 409, `watch` waits.
  **This is a change:** two `index` at the same time used to work both.
- **`repo-intel diff`** (ADR 43): what the changes since a commit can affect, with `--base main` for a whole branch. In the core it is `getDiffImpact()`; there is no MCP tool and no route for it.
- **git without the settings of the repository** (ADR 43): it runs in a directory of its own, with our configuration and a copy of the branches and tags. Of the repository it opens nothing but the objects. Our own code compares the files.
- **`repo-intel.json`** (ADR 42): `exclude`, with the patterns of `.gitignore`. It can do nothing else, and a mistake in it stops the scan.

**What the reviews found, and is closed**

- **Older than M4b:** an `index.db-journal` that comes with a repository could make `index` open a network path (ADR 24). In CommonJS files, `exports.b = exports.a` could lead to another declaration of the same name, and
  the names in `Object.freeze({ … })` and `{ ...base }` were missing (ADR 40).
- **In the first version of M4b:** on Windows, `INFO/alternates` in other letters sent git to a network path. On Linux, `watch` missed all changes in a directory that had been replaced, and watched `/usr` if a known
  file had become a link to it; Node.js does that with `recursive`, so `tree-watcher.ts` does not use it there. A `.git/config` of spaces held up `diff` for minutes. A link given with `--db` led to endless updates.

**Changed files:** new are `core/src/git/{program,snapshot,changes}.ts`, `core/src/graph/diff.ts`, `core/src/scan/{watch,tree-watcher}.ts`, `core/src/db/lock.ts`, `core/src/fs/config.ts`, `cli/src/commands/{diff,watch}.ts`, and the tests
`config`, `diff`, `git`, `lock`, `watch` and `git-repo` in `core` and `diff` and `watch` in `cli`. Changed: `core/src/ast/{commonjs,indexer,lookups}.ts`, `core/src/{contracts,index}.ts`, `core/src/db/location.ts`, `core/src/fs/{policy,scan,walk}.ts`
(`policy` only has two limits more), `core/src/graph/dependencies.ts`, `core/src/scan/{temporary,update}.ts`, `core/src/search/embed.ts`, `cli/src/{args,output,run}.ts`, `cli/src/commands/index.ts`, `server/src/errors.ts`, the tests `commonjs`, `helpers`,
`args`, `index`, `programs`, `signals` and `reindex`; `ci.yml` (`fetch-depth`), both READMEs, ADR 7, 12, 22, 24, 25, 30 and 40, and 42 to 44, which are new.

**Tried on real code:** `diff` lists the same files as git for the last two commits of this repository. `watch` followed a clone of it through checkouts and a stash, and ended with the same number of files as a new index. 794 installed CommonJS files were loaded and
compared with what is found in them: 4220 names, none that is not there at runtime. The second review ran `watch` for 100 s at a time with random moves, replacements and links, and compared each result with a new index.

**Weak spots**

- **Nobody else has seen the fixes after the second review.** They are small, and each has a test: the check every 5 s survives an error, an ordinary journal is played back again, names that differ in case for deleted files, the names of reftables.
- **`serve` and `mcp` end if nobody reads their stderr** and they have something to log (`EPIPE`), since M3. `watch` does the same. Settled in M5.
- git still parses the objects of a repository that is not trusted. A hole in git itself would be one here.
- What is swapped between the check and git, or between the check and `watch`, is not noticed (as in ADR 6).
- `diff` reads all source files each time. It does not know a new file before it is indexed, nor who imported a deleted file through an alias.
- After a second Ctrl+C or a `SIGKILL`, `diff` leaves a `repo-intel-git-*` directory in the temporary directory, and nothing removes it.
- The tests of `watch` wait for real changes and take about 45 s. On a very slow machine, a wait of 20 s could be too short.

**Not verified:** anything on macOS, where `watch` uses FSEvents; Ctrl+C in a real console of Windows; a real network share, or a drive that disappears; too few inotify watches; `watch` with the real embedding model;
`diff` in a large repository (the time grows with the number of source files); the workflow, which has never run.

## M5: done

On top of `cf3734f`. The schema, the dependencies, the port, `MAX_RESOURCE_CHARS` and the deny list are as they were.
**`INDEXER_VERSION` went from `"7"` to `"8"`,** because some imports in monorepos lead somewhere else now, see below: the next `index` parses every file once, and keeps the embeddings.

| Check                                  | Windows 10                                             | Linux (WSL2, Ubuntu 26.04)                             |
| -------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------ |
| `pnpm typecheck`, `pnpm lint`          | exit 0                                                 | exit 0                                                 |
| Tests: core, cli, mcp, server, web     | 298 + 32 + 25 + 28 + 20 = 403 pass, 0 fail, 36 skipped | 299 + 46 + 30 + 34 + 20 = 429 pass, 0 fail, 10 skipped |
| Skipped                                | as in M4b                                              | as in M4b                                              |
| `pnpm test:package`: 6 tests           | pass                                                   | pass                                                   |
| Browsers: 8 scenarios, 2 ways to serve | Chromium, Firefox and WebKit: 48 pass                  | not run: no browsers there                             |
| Scenarios with the installed package   | 245 checks pass, and 6 monorepos                       | 240 checks pass, and 6 monorepos                       |

The final run went strictly one after the other.

**What was tried,** always with the package installed from its tarball, by a script outside of this repository:

- **CLI:** every command and its help, exit codes, refused paths, `--db`, a path with a space and an umlaut, a reader that closes early; `repo-intel.json` with five kinds of mistakes; `diff` for the working tree, a branch, a deleted
  and a new file, a linked working tree, and settings of git that would start a program; `watch` next to `serve`, with a mistake in the configuration, a renamed directory and `git stash`, compared with a new index; two `index` at once, and `index` during a reindex.
- **HTTP:** every route says the same as the command line; errors, foreign `Host` and `Origin`, a taken port, the page and its files. **MCP:** all tools and resources in both protocols, over HTTP and stdio, also with `repo-intel` from `PATH`, which is a `.cmd` file on Windows, and with a language model service on `127.0.0.1`.
- **On Windows only:** the real embedding model, also with `watch`; Ctrl+C in a real console (sent with `GenerateConsoleCtrlEvent`), which ended `index` with 130, and `watch` and `serve` with 0; the page with this repository, by hand. The last two were tried before the last changes in the resolver, the rest after them.
- **Monorepos** of npm and pnpm, really installed (offline, without scripts), and of Yarn and Bun, whose links were made by hand, since neither is on this machine: the same targets after a clone, installed and built.
- **`diff` in this repository:** 0.8 s for 189 files, also with `--base f38af77`, where it lists the same number of files as git (43). One run each.

**What was found, and is closed**

- **`EPIPE` of stderr** no longer ends `serve`, `mcp` and `watch` (ADR 22). A test for each of them failed before.
- **An import could lead to the wrong file in a monorepo that is installed, but not built** (ADR 35). If `main` names a file in `dist` that is not there yet, the import led to an `index.js` or `index.d.ts` next to the `package.json`, not to `src`, and stayed there after the build
  until some file was added or removed. What is found without an installation stays the same with one now.
- **By the review:** with `"lib": "link:../fork"`, imports led to `lib` instead of `fork`; `index.cjs` that a package names was replaced by the `index.ts` next to it; `/api/health` and `/api/reindex` ignored unknown parameters; the message of `--offline` told users of the command line to "create the embedder".
  The second round found three regressions in the first version of the fix: an installed root package, `publishConfig.directory` of pnpm, and a `node_modules` that is a link to the outside. All three have a test now.
- **Docs:** the README says what happens if `stdout` or `stderr` is closed, that `.pnp.cjs` and `.yarn/` are indexed if they are committed, when the server answers 503 and 400 without a body, and that some MCP clients cannot start a `.cmd` file. All paths of its map exist. ADR 22, 35 and 37 are up to date.

**Changed files:** `core/src/ast/{indexer,resolve,workspace}.ts`, `core/src/search/embedder.ts`, `cli/src/{output,run}.ts`, `server/src/app.ts`, the tests `core/test/{embed,workspace}`, `cli/test/programs`, `server/test/api` and
`packaging/package.test.ts` (`watch`, `diff` and `repo-intel.json` in the installed package), `README.md`, ADR 22, 35 and 37, this file.

**Compared with `cf3734f`:** 48 generated monorepos, not installed, installed, or installed and built, about 15,000 imports with the old and the new code. 264 lead to `src/index.ts` now instead of the `index` next to the `package.json`; all others are the same. This repository: 933 imports, no difference.

**Weak spots**

- **Nobody else has seen the fixes after the second review.** They are about 15 lines in `resolve.ts` and `workspace.ts`, with a test for each case. The comparison above was made after them.
- With an installation, more is found than after a clone in a few cases (ADR 35), so two people can get different answers for those.
- `watch` without a reader for stdout and stderr goes on until its next result, so for as long as nothing changes.
- `commonjs.ts`, `modules.ts` and `symbols.ts` import each other, but the way back to `commonjs.ts` is an `import type`. So there is no cycle at runtime, and `repo-intel cycles` shows it only with `--include-type-only` (ADR 45).
- What was listed in M4b still holds, apart from the `EPIPE`.

## Before a release

Apart from what is said to be done, to work or to pass, none of this has been checked. The sections above say what was known at the end of each milestone, so
what is "not verified" there can be settled here.

| What                               | State                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@laden-st/repo-intel` on npm**  | Done: 0.2.1 is `latest` since 2027-01-01, staged by `publish.yml`, see [below](#to-publish-021). On 2026-12-30 the Trusted Publisher was `Valid`, npmjs.com showed the provenance, and tokens that bypass 2FA are disallowed. `npm audit signatures` passed for 0.2.0 and 0.2.1, see [below](#what-was-tried-by-hand)                                                                                                                          |
| A real language model              | `explain_with_llm` worked with DeepSeek, see [below](#what-was-tried-by-hand). Open: other services, errors of a real one, long answers, a call from Claude Code                                                                                                                                                                                                                                                                               |
| The documentation                  | Done and pushed in `912dc83`. The README of the package links to the guides on `main`, and they are there                                                                                                                                                                                                                                                                                                                                      |
| CI on GitHub                       | All five checks pass for `d41c65e`, all of them on their first attempt; `publish.yml` ran for `v0.2.0` and `v0.2.1`, see [below](#what-ci-has-shown). Open: whether the [race in `signals.test.ts`](#open-risks) is gone on macOS, [Firefox on Linux](#open-risks), and, with low priority, the [crash with `0xC0000005`](#open-risks) on Windows, seen once. One test of `watch` can still fail on a busy machine. `actionlint` was never run |
| Reports of vulnerabilities         | Private vulnerability reporting is on since 2026-12-28, and `README.md` links to the form. There is no `SECURITY.md`. Nobody has sent a report to try it                                                                                                                                                                                                                                                                                       |
| macOS                              | Its tests pass in CI, and 0.2.1 from the registry works on arm64, see [below](#what-was-tried-by-hand). Open: Intel; the page in a browser; `watch` for long or in a large repository; names that differ in case; links to a network path                                                                                                                                                                                                      |
| Firefox on Linux                   | `page.goto` hung 3 times in the 208 runs of a scenario with `serve --ui` in CI, probably because of a bug in Playwright, see [Open risks](#open-risks). The page of 0.2.1 from the registry loaded at the first attempt                                                                                                                                                                                                                        |
| Safari, released Firefox and Edge  | Tried were WebKit, Firefox and Chromium of Playwright, and the browser in the Claude app; on Linux only the first three                                                                                                                                                                                                                                                                                                                        |
| A screen reader                    | Names and roles are there, but nobody has listened to the page. The graph is a canvas; the list next to it has the same files                                                                                                                                                                                                                                                                                                                  |
| Claude Code or an editor as client | Claude Code 2.1.233 used the five tools without a language model, see [below](#what-was-tried-by-hand). Open: daily work, its own choice of a tool, tools over HTTP, Claude Desktop, VS Code                                                                                                                                                                                                                                                   |
| Yarn and Bun                       | Yarn 1, 2 and 4 with Plug'n'Play work, really installed, see [below](#what-was-tried-by-hand). Open: a real project with it, and Bun. The links of Bun, and of Yarn without it, were made by hand                                                                                                                                                                                                                                              |
| Downloading the model              | The installed package did it on Windows 10, Ubuntu 26.04 (x64) and macOS 26 (arm64), see [below](#what-was-tried-by-hand). Open: a proxy, a connection that breaks off                                                                                                                                                                                                                                                                         |
| Large repositories                 | Tried with 545 real and with 3000 generated files, see [below](#what-was-tried-by-hand). Open: a real one with thousands of files, too few inotify watches (`ENOSPC`), a network share                                                                                                                                                                                                                                                         |
| An installation from the registry  | 0.2.1 works in an empty directory on Windows 10, Ubuntu 26.04 (x64) and macOS 26 (arm64): vectors, MCP over stdio and HTTP, and the page in Chromium, WebKit and Firefox, each on one system, see [below](#what-was-tried-by-hand). Open: pnpm, an existing project, Linux on arm64 or with musl, macOS on Intel, `explain_with_llm`                                                                                                           |
| A global installation              | `npm install --global` works on Windows, from a `.tgz` and from the registry of npm (0.1.0 and 0.2.0). Open: 0.2.1, Linux, macOS, and pnpm with `--global`                                                                                                                                                                                                                                                                                     |
| `--version`                        | Done in `fe3f744`: `repo-intel --version` or `-V`, instead of a command. `pnpm test:package` asks the installed package for it                                                                                                                                                                                                                                                                                                                 |

### To publish 0.1.0

Prepared on 2026-12-28: `private: true` is out of the manifest that `packaging/build.ts` writes, and `package.test.ts` checks that; `CHANGELOG.md` is new; the READMEs and the
guides install `@laden-st/repo-intel` from npm and say what the trials below have shown. `private: true` stays in the manifests at the root and in `packages/*`.

Done on the same day, each with a yes of the owner:

1. **Commit and CI:** `d39408c` is pushed, and all five checks passed, see [What CI has shown](#what-ci-has-shown).
2. **GitHub:** the annotated tag `v0.1.0` and the [release](https://github.com/laden-st/repo-intel/releases/tag/v0.1.0), with the `.tgz` and `SHA256SUMS.txt`.
3. **npm:** [`@laden-st/repo-intel`](https://www.npmjs.com/package/@laden-st/repo-intel) 0.1.0 is the same `.tgz`, built from `d39408c`. What the registry delivers is equal to it, byte for byte.
4. **Installed from the registry** on Windows 10, see [below](#what-was-tried-by-hand). Both guides and the table above say so.

What was open then is settled or listed for [0.2.0](#to-publish-020). 0.1.0 was published by hand; since 0.2.0, `publish.yml` stages the versions with trusted publishing (ADR 48).

After the release, `99219b8` (2026-12-29) brought this file and the guides up to date.

### To publish 0.2.0

Done on 2026-12-29. Every commit, push, tag and publication needs its own yes of the owner, for the next version too.

| Step                                             | State                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------- |
| **A:** web UI (ADR 47)                           | Pushed as `141d362` on 2026-12-29. All five checks of CI pass                   |
| **B:** READMEs, guides, ADR 47 and 48, this file | Pushed as `5b39070` on 2026-12-29                                               |
| **C:** `.github/workflows/publish.yml`           | Pushed as `58a5770` on 2026-12-29. Its first run, for `v0.2.0`, passed (ADR 48) |
| **D:** the release                               | Pushed as `14b98d3` on 2026-12-29, then tagged and published, see below         |

Step D, in this order:

1. **Commit and CI:** B, C and D are pushed. All five checks passed for `14b98d3`, Windows at the second attempt, see [What CI has shown](#what-ci-has-shown).
2. **The tag:** `v0.2.0` is annotated, its object is `21d94b3`, and it points to `14b98d3`. It started `publish.yml` for the first time: run [52513028721](https://github.com/laden-st/repo-intel/actions/runs/52513028721), all three jobs passed.
3. **npm:** the workflow staged [`@laden-st/repo-intel`](https://www.npmjs.com/package/@laden-st/repo-intel) 0.2.0 with the id `024fcaaf-f4cf-4b19-a5ff-1106a14cebc4`, and the owner approved it on npmjs.com with the second factor. `latest` is `0.2.0`.
4. **GitHub:** the owner published the draft of the [release](https://github.com/laden-st/repo-intel/releases/tag/v0.2.0), with the `.tgz` and `SHA256SUMS.txt`. It is the latest one.
5. **The same file in both places:** the `.tgz` of npm and that of GitHub have the SHA-256 `5cd4f15e1d8fbfd11aa22ced7d1363514a6cd525656992c6982420c03fdc9779`. npm has a provenance for it (SLSA v1), which names `publish.yml`, `refs/tags/v0.2.0` and `14b98d3`.
6. **Installed from the registry** on Windows 10 on 2026-12-30, see [below](#what-was-tried-by-hand).
7. **On npmjs.com,** seen in a screenshot and confirmed by the owner on 2026-12-30: the Trusted Publisher (`publish.yml`, only `npm stage publish`) has the status `Valid`, and a green mark for the provenance is next to `0.2.0`. The owner has saved "Publishing access" as "Require two-factor authentication and disallow bypass 2fa tokens (recommended)".

Still open:

- **An installation from the registry** with pnpm, and into an existing project.
- **With the package from the registry:** `explain_with_llm`.

Linux, macOS, the download of the model into an empty cache, and the page in Firefox and WebKit were open here until 2027-01-01. They were tried with [0.2.1](#to-publish-021), not with 0.2.0.

The signatures, `mcp`, the page in Chromium and the search with vectors were open here until 2026-12-30, see [below](#what-was-tried-by-hand).

**Step A** changed 12 files, all in `packages/web`: type-only imports are off by default, more than 100 indexed files begin with "Start here", and Search and Symbols have examples. On Windows 10, `pnpm typecheck`, `pnpm lint` and `pnpm build` ended with exit 0, and the tests had 417 pass, 0 fail,
36 skipped. The browsers had 72 of 72, 12 scenarios with 2 ways to serve in each of three. Those of Firefox ran with a copy of the browser, because it does not start from its usual place inside of the Claude app (see [M2](#m2-done)), so `pnpm e2e` as one command was not green here. In CI it was.

- **Known, and no reason to wait:**
  - `isSameIndex()` in `examples.tsx` compares lists of paths that are joined with line breaks. A name with a line break in it, which Windows does not allow, could make two different lists look the same. Then the examples would not be looked for again.
  - The filter looks for a part of the path, so a folder of "Start here" can bring files of other folders (ADR 47).
  - The browser tests run the built page only. An error that only the development build of Solid reports is not seen there; one of this kind was found by hand and fixed in step A.
- **Not tried:** the start screen in a real large repository, only with up to 2600 generated files; the examples with real embeddings.
- **`hono` 5.0.6** is out, and 5.0.5 is installed. There is no hurry: neither `trailingSlash` nor `etag`, which it fixes, is used here, and `pnpm audit` knows no vulnerability.

### The six debts after 0.2.0

Looked at on 2026-12-30, for `8179051`. Two were worth a change:

| Debt                                                                              | What was found                                                                                                                                                                                                                                    | State                                        |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 1. `isSameIndex()` in `examples.tsx` joins paths with line breaks                 | It also compares the revision, so a name with a line break is not enough. The worst result are old examples until the next Reindex                                                                                                                | Left as it is                                |
| 2. The second test in `crash.test.ts` did not show its exit codes                 | A `0xC0000005` would not have been noticed there                                                                                                                                                                                                  | Done: it prints them and does not check them |
| 3. In `workspace.ts`, any installed link with the name of the root means the root | Wrong only if another package of the repository is installed under that name. Nothing leaves the repository, and reviews had found three regressions in this place                                                                                | Left until there is a real case              |
| 4. `isSafeConfig()` in `resolve.ts` had no limit                                  | **A bug, also in 0.2.0:** with a package in `extends` that has two links to its own directory, a file with imports costs 60 s and is left out as timed out. Nothing outside is read. It takes a repository made for it, with `node_modules` in it | Fixed (ADR 11), with tests                   |
| 5. A link with the target `C:foo`, in `paths.ts`                                  | Windows makes a full path of it when the link is made, and `resolveInRepo()` checks the real path again. No way out was found                                                                                                                     | No change needed                             |
| 6. `async` handlers in `stdio.ts` and `server/src/run.ts` that nobody waits for   | If closing failed, the exit code would be 1, with a stack trace. No case was found where it does                                                                                                                                                  | Left as it is                                |

- **The case of debt 4 now** takes about 10 ms. The `tsconfig.json` is reported as one that could not be loaded, and the import in the file is resolved.
- **Found on the way and fixed with it:** many entries in `extends` that lead to the same long chain of packages. Each of them walked through all of it again.
- **`INDEXER_VERSION` went from `"8"` to `"9"`** on 2026-12-31, so that a file that an older version stored as timed out is parsed again. The next `index` parses every file once. Tried on Windows 10 with an index made by the code of `8179051`, which in `packages/core/src` is that of 0.2.0, and a made-up embedder:
  - A chunk with the same context and text keeps its row and its vector. In the copy of the fixture, these were all 38 chunks, and nothing was embedded again.
  - The file that had timed out was parsed, and its import was resolved. It had been cut without its symbols, so its 2 chunks were replaced by 4 others, which had to be embedded. The 2 chunks of the other file kept their vectors.
- **Fixed on 2027-01-02, after 0.2.1, in `d41c65e`:** after such an update, the warning about the `tsconfig.json` that could not be loaded was missing in `index` and `status` until a file was added, removed or renamed, or a configuration changed. Every version up to 0.2.1 has this. `finish()` in `indexer.ts` stored the list of these files
  only if the state of the tree had changed, and a new version did not count as that. Now it does (ADR 12), and the first scan corrects the list in an index that is there already.
  - The same place had a second way to miss a warning, without an update: the first import next to a broken `tsconfig.json`. That is fixed too.
  - Four tests in `resolve.test.ts` hold this. Three of them failed before the fix; the fourth, a scan without changes, passed before too.
  - Checks on Windows 10: `pnpm typecheck` and `pnpm lint` ended with exit 0, and core had 305 pass, 0 fail, 11 skipped. The tests of the other packages were not run here, but all of them passed in [CI](#what-ci-has-shown). `CHANGELOG.md` does not have the fix yet.
- **Weak:** nobody else has reviewed these changes.
- **Checks** on Windows 10: `pnpm typecheck` and `pnpm lint` ended with exit 0, and the tests of core, cli, mcp, server and web had 301 + 33 + 25 + 28 + 33 = 420 pass, 0 fail, 36 skipped. In CI they passed on Linux and macOS too, see [What CI has shown](#what-ci-has-shown).
- **The same checks with version `"9"`:** in the run of all packages at once, one test of core failed: "a journal that cannot be read ends the scan, and not the program", which gives a process 0.3 s to start. By itself, `isolated.test.ts` passed, and so did all of core: 301 pass, 0 fail, 11 skipped. The other four
  packages had no failure. Since [step B](#step-b-of-the-reliability-work), this test waits for the process.

### Step B of the reliability work

Prepared on 2027-01-02, on top of `d41c65e`, and not committed. Only tests, docs and one comment in `db/state.ts` changed.

- **Signals:** `hold.ts` (new) is loaded into the process that scans. It stops before the 101st file of `src/many/`, when about 100 are committed, and waits for the signal for at most 45 s. A file shows the test that it got there. `startProgram()` has the option `isHeld` for it,
  and only the tests that interrupt a large scan use it: 10 in `cli` and 4 in `server`. No check is weaker, and `watch` has to have stored something too.
- **`isolated.test.ts`:** in "a journal that cannot be read ends the scan, and not the program", the clock of the watchdog stands still until the process has made the journal.
- **`resolve.test.ts`:** three limits of time went from 2 s to 20 s, like that of the fourth such test. The first case took 65 ms in WSL, so a slow machine has much room. But a slowdown that stays below 20 s is not noticed any more.
- **Checks on Windows 10,** with Node.js 26.15.1: `pnpm typecheck` and `pnpm lint` ended with exit 0. All packages at once had 424 pass, 0 fail, 36 skipped: core 305 + 11 skipped, web 33, mcp 25 + 5, server 28 + 6, cli 33 + 14. The signals are among those that are skipped there. `hold.ts` was tried by hand, also from a path with spaces:
  it held `child.ts` with 100 files stored, and without a signal it ended the scan with an error.
- **Checks on Linux,** Ubuntu 26.04 in WSL, with the same sources and the Linux packages of an earlier installation: `signals.test.ts` passed in `cli` (14 of 14) and in `server` (6 of 6), and `isolated.test.ts` and `resolve.test.ts` passed too. The other tests were not run there.
- **Not verified:** macOS, where the race was seen, and CI. Nobody else has reviewed the changes.

### To publish 0.2.1

Done on 2027-01-01, prepared on 2026-12-31. Every commit, push, tag and publication needs its own yes of the owner, for the next version too.

| Step                                                                                       | State                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| **A:** the fix of debt 4, `INDEXER_VERSION` `"9"`                                          | Pushed as `7477ea1` on 2026-12-31                                        |
| **B:** `version.ts`, `CHANGELOG.md`, the version in `README.md` and both guides, this file | Pushed as `4855b41` on 2026-12-31                                        |
| **C:** the date of the release in `CHANGELOG.md`                                           | Pushed as `aeb7dbc` on 2027-01-01, because the release moved to that day |
| **D:** the release                                                                         | Tagged and published on 2027-01-01, see below                            |
| **E:** the docs after the release, `AGENTS.md`                                             | Pushed as `3aecdcc` on 2027-01-01                                        |

Step D, in this order:

1. **CI:** all five checks passed for `aeb7dbc` at the first attempt. For `4855b41`, macOS needed a third one, see [What CI has shown](#what-ci-has-shown).
2. **The tag:** `v0.2.1` is annotated, its object is `a989afc`, and it points to `aeb7dbc`. It started `publish.yml`: run [53121408129](https://github.com/laden-st/repo-intel/actions/runs/53121408129), all three jobs passed at the first attempt.
3. **npm:** the workflow staged [`@laden-st/repo-intel`](https://www.npmjs.com/package/@laden-st/repo-intel) 0.2.1 with the id `0f464c87-e342-4fed-bcc2-6bf857f68394`, and the owner approved it. It is public since 2027-01-01T09:58:35Z, and `latest` is `0.2.1`.
4. **Provenance:** SLSA v1, [entry 4690230327](https://search.sigstore.dev/?logIndex=4690230327) in the log of Sigstore. It names `publish.yml`, `refs/tags/v0.2.1` and `aeb7dbc`.
5. **GitHub:** the draft of the [release](https://github.com/laden-st/repo-intel/releases/tag/v0.2.1) was published with a yes of the owner at 2027-01-01T10:02:59Z, and it is the latest one. The page and both files answer with HTTP 200 without a login.
6. **The same file in both places:** the `.tgz` of npm and that of GitHub have 813,578 bytes and the SHA-256 `54b8ea196820c892c15808985c496ef9e9b4cb00165365074af316b08bacf1c1`. `SHA256SUMS.txt` has 96 bytes and the SHA-256 `9a2f6876768dad7417510868bd5231713452c85727e9b80621164e55e4b717a2`.
7. **Installed from the registry** on Windows 10, Ubuntu 26.04 and macOS 26 on the same day, see [below](#what-was-tried-by-hand).

- **Checks of B** on Windows 10: `pnpm typecheck` and `pnpm lint` ended with exit 0, and `pnpm test:package` passed 7 of 7. In the run of all packages at once, the same test of core as [before](#the-six-debts-after-020) failed, "a journal that cannot be read ends the scan, and not the program". Core by itself had no failure, which makes
  420 pass, 0 fail, 36 skipped.
- **Still open** with 0.2.1 from the registry: a global installation, pnpm, an installation into an existing project, Linux on arm64 or with musl (Alpine), macOS on Intel, the page in a browser on macOS, `explain_with_llm`, and an assistant as the client of MCP.

### What was tried by hand

On 2026-12-28, on Windows 10 with Node.js 26.15.1, for `912dc83`; only the installations from the registry were for the released packages, that of 0.2.0 on 2026-12-30 and those of 0.2.1 on 2027-01-01, which were also made on Ubuntu and macOS. No bug was found in the code. What is still open is in the table above.

With the installed package:

- **`npm install --global --ignore-scripts`** of the `.tgz`, npm 11.21.3: 57 packages, 502 MB. `repo-intel --version` answered in Git Bash, PowerShell and cmd.
- **0.1.0 from the registry:** `npm install --global --ignore-scripts @laden-st/repo-intel@0.1.0`, npm 11.21.3: 57 packages. `--version`, and `index --no-vectors --offline` and `status` on a copy of the fixture, ended with exit 0.
- **0.2.0 from the registry,** on 2026-12-30, installed the same way: 57 packages. `--version` said `repo-intel 0.2.0`; `index --no-vectors --offline` (23 files) and `status` on a copy of the fixture ended with exit 0. `serve --ui --offline --no-vectors` was started with `node` and the file of the package, not with the
  command `repo-intel`: `/api/health` answered `{"ok":true,"version":"0.2.0"}`, `GET /` answered 200, and Ctrl+C ended it with exit 0 and a free port. No browser opened the page. The package was uninstalled afterwards.
- **0.2.0 from the registry, once more** on 2026-12-30, with `npm install --ignore-scripts` into an empty directory:
  - `npm audit signatures`: 57 packages with verified signatures, 25 with verified attestations, exit 0. For our package these are the publication on npm and the provenance (SLSA v1), which names `publish.yml`, `v0.2.0` and `14b98d3`.
  - `index --offline` with a model that was in the cache already: 23 files and 38 chunks with vectors in 2.3 s, and `search` was `hybrid`.
  - `mcp` over stdio: the five tools that need no language model and `repo-intel://status` answered without an error, and the process ended with exit 0 once its input was closed. `explain_with_llm` was not called.
  - `serve --ui` in the Chromium of Playwright: type-only imports are off, Search has three examples and Symbols one, and a click on an example found 10 places. No error in the console, no failed request, no request to another host.
- **0.2.1 from the registry,** on 2027-01-01, with `npm install --ignore-scripts` into an empty directory: 57 packages, and npm knew no vulnerability.
  - `npm audit signatures`: 57 of 57 packages with verified signatures, 25 with verified attestations.
  - `--version` said `repo-intel 0.2.1`. On a copy of the fixture, `index --no-vectors` (23 files in 0.4 s), `status`, `search --fts-only` and `cycles` ended with exit 0 and the right results.
  - `mcp --no-vectors --offline` over stdio said version 0.2.1 and listed its six tools, and ended with exit 0 once its input was closed. `serve --ui` answered with 200 for the page and its script.
  - **The fix of 0.2.1:** a repository whose package in `extends` has two links to its own directory was indexed in 0.4 s, with the warning about the `tsconfig.json`, and the import in it was resolved.
- **Phase 3a: 0.2.1 from the registry, once more on Windows 10,** on 2027-01-01, with npm 11.21.3 into an empty directory, with vectors this time. 57 of 57 signatures and 25 attestations again.
  - `index` with an empty `--cache-dir` downloaded the model, 5 files and 23,685,697 bytes, and was done after 19.8 s: 23 files, 38 chunks with vectors. `status` said `vectorMode: available` (sqlite-vec v0.1.9) and `pendingChunks: 0`, and `search --offline` was `hybrid`.
  - `mcp` over stdio: the five tools that need no language model and `repo-intel://status` answered right, stdout had only JSON-RPC, and the end of stdin ended it with exit 0.
  - `/mcp` over HTTP: 200 for `initialize`, `tools/list` and two tools, 202 for a notification, 405 for `GET`; a foreign `Origin` got 403 from `/api/status`. Ctrl+C ended `serve --ui` with exit 0 and a free port.
  - The page worked in Chromium 153 and WebKit 26.6 of Playwright 1.63.0: the graph, the examples in Search (three) and Symbols (one), no error, and no request to another host.
  - **Not done:** Firefox did not start inside of the Claude app (`spawn UNKNOWN`, see [M2](#m2-done)), and `explain_with_llm` was skipped, because its variables were not set.
- **Phase 3b: 0.2.1 from the registry on Ubuntu 26.04 (x64) and macOS 26 (arm64),** on 2027-01-01, in run [53156961284](https://github.com/laden-st/repo-intel/actions/runs/53156961284) of a temporary workflow. Its commit `a59712d` was on the branch `tmp/verify-021-registry`, which is deleted on GitHub and here; the run can still be read. Both jobs passed at the first attempt.
  - `npm install --ignore-scripts` into an empty directory: 58 packages, one more than on Windows, with 58 of 58 signatures and 26 attestations.
  - `index` with the download of the same 5 files took 4.8 s on Ubuntu and 5.6 s on macOS. `status`, `search`, `mcp` over stdio and `/mcp` over HTTP had the same results as in phase 3a, and `SIGINT` ended `serve --ui` with exit 0 and a free port.
  - The page worked in Firefox 155.0 on Ubuntu, at the first attempt and without an error. On macOS no browser was tried, on purpose.
  - The fix of 0.2.1: indexed in 0.4 s on both, with the warning about the `tsconfig.json`, and the import was resolved.
- **The links to headings on GitHub,** on 2026-12-30: 6 of 6 that were opened scroll to their heading in Chromium, and all 179 links with an anchor in the guides, `README.md` and `CHANGELOG.md` have a target.
- **The model** was downloaded into an empty `--cache-dir`: 5 files, 23,685,697 bytes. With indexing the fixture, it took 30.0 s. After that, `search --offline` was `hybrid`.
- **Claude Code 2.1.233,** one run of `claude -p` over stdio on the fixture, with prepared arguments: `search_code`, `find_symbol`, `trace_dependencies`, `resolve_export`, `find_cycles` and `repo-intel://status` answered right,
  in 8.2 s and without a refused permission. `"command": "repo-intel"` is enough on Windows if Node.js 26.15.1 is in the `PATH` of Claude Code.
- **`explain_with_llm`** with `https://api.deepseek.com` and `deepseek-flash`, one call: 2.0 s, 2 verified citations, 0 rejected. The key was not in the result, in stderr or in the files that were written.

With the sources:

- **A real project** in TypeScript and React, 545 files: no warnings and no syntax errors. `deps` and `impact` were the same as with the resolver of TypeScript 4.8.4 for 545 of 545 files, leaving out 48 imports of `.svg`, which
  TypeScript does not resolve.
- **3000 generated files with 11,598 edges:** the graph has 1,199,841 characters, and `repo-intel://graph` refused it as it should. The page said after 0.9 s that this is too much to draw. After a change in one file, `diff` took
  2.5 to 2.7 s, and `watch` was done 1.1 s after the change.
- **Yarn 1, 2.4 and 4.19.0 with Plug'n'Play,** in small monorepos made for this: imports between the packages led to the sources, without `node_modules`. Yarn 1 and 2 write `.pnp.js`, which the example in the guides did not leave
  out. It is `[".pnp.*", ".yarn/"]` now, which was tried with all of them.

Other programs ran at the same time, so the times only show the order of magnitude.

### What CI has shown

**The runs for 0.2.1:**

- [52943257082](https://github.com/laden-st/repo-intel/actions/runs/52943257082) of 2026-12-31, for `4855b41`, passed at the third attempt; only macOS was started again. In the first, three tests of `signals.test.ts` failed there, because the scan was over before the signal came, see [Open risks](#open-risks). In the second, GitHub had no machine with macOS and
  cancelled that check after 15 minutes in the queue. In the third, all five checks were green.
- [53119634444](https://github.com/laden-st/repo-intel/actions/runs/53119634444) of 2027-01-01, for `aeb7dbc`, passed all five checks at the first attempt.
- [53121408129](https://github.com/laden-st/repo-intel/actions/runs/53121408129) of 2027-01-01 is the second run of `publish.yml`, for the tag `v0.2.1`. All three jobs passed at the first attempt, "Build and test" on Linux with 446 pass, 0 fail, 10 skipped.
- [53151426895](https://github.com/laden-st/repo-intel/actions/runs/53151426895) of 2027-01-01, for `3aecdcc`, passed at the second attempt; only the browsers were started again. In the first they had 71 of 72, because Firefox hung once in `page.goto`, see [Open risks](#open-risks). In the second they had 72 of 72. Between `aeb7dbc` and `3aecdcc`, only `.md` files had changed.
- [53337165917](https://github.com/laden-st/repo-intel/actions/runs/53337165917) of 2027-01-02, for `8d79a49`, passed all five checks at the first attempt, the browsers with 72 of 72. Between `3aecdcc` and `8d79a49`, only `.md` files had changed.
- [53343795524](https://github.com/laden-st/repo-intel/actions/runs/53343795524) of 2027-01-02, for `d41c65e`, the step after 0.2.1 that fixed the list of broken configurations, passed all five checks at the first attempt, the browsers with 72 of 72.
- [53156961284](https://github.com/laden-st/repo-intel/actions/runs/53156961284) of 2027-01-01 is not a run of `ci.yml`, but the one of [phase 3b](#what-was-tried-by-hand).

The four runs of `ci.yml` up to `8d79a49` ended with the same numbers: on Linux 446 tests passed, 0 failed and 10 were skipped, on Windows 420, 0 and 36, and on macOS 443, 0 and 13. For `d41c65e`, which has four more tests in core, it was 450, 424 and 447, with as many skipped and none failed. `pnpm test:package` passed 7 of 7 on each of them. In the run for `aeb7dbc`, the browsers passed all 72 scenarios.

**The run for 0.2.0** is [52508877337](https://github.com/laden-st/repo-intel/actions/runs/52508877337) of 2026-12-29, for `14b98d3`. All five checks passed, Windows at the second attempt; only that check was started again. On Linux, 443 tests passed, 0 failed and 10 were skipped, on Windows it was 417, 0 and 36, and on macOS 440, 0 and 13.
`pnpm test:package` passed 7 of 7 on each of them, and the browsers passed all 72 scenarios.

The first attempt on Windows failed in one test, "a file that crashes the parser costs neither the index nor another crash", at `crash.test.ts:50`: the process that parses ended with `0xC0000005` (access violation) and not with `0xC00000FD` (stack overflow). The command itself ended with 0 and said that it goes on without
the file, as it should. The cause is not known, see [Open risks](#open-risks).

**The runs after that** are of 2026-12-30. [52721619465](https://github.com/laden-st/repo-intel/actions/runs/52721619465) for `fc86d0e` passed all five checks at the first attempt. [52726390832](https://github.com/laden-st/repo-intel/actions/runs/52726390832) for `8df3e6d` and
[52728992667](https://github.com/laden-st/repo-intel/actions/runs/52728992667) for `f71c2b7` count as failed only because GitHub had no machine with macOS and cancelled that check; the other four passed, and neither was started again. These two commits only added and changed a temporary workflow. On Windows, all three had 417 pass, 0 fail, 36 skipped.
[52750067100](https://github.com/laden-st/repo-intel/actions/runs/52750067100) for `8179051` ended in the same way: macOS was cancelled after 15 minutes in the queue, before its tests, and the other four passed. So nothing between `fc86d0e` and `7477ea1` has run on macOS.

**The run for the fix in `extends`** is [52935582193](https://github.com/laden-st/repo-intel/actions/runs/52935582193) of 2026-12-31, for `7477ea1`. All five checks passed at the first attempt. On Linux, 446 tests passed, 0 failed and 10 were skipped, on Windows it was 420, 0 and 36, and on macOS 443, 0 and 13. `pnpm test:package` passed 7 of 7 on each of them, and the browsers passed all 72 scenarios.
The three new tests in `resolve.test.ts` passed on all three systems. The second test in `crash.test.ts` showed its three crashes: `0xC00000FD` each time on Windows, and `SIGSEGV` each time on Linux and macOS.

**The search for `0xC0000005`** used that workflow, `diagnose-windows-crash.yml`, which was started by hand. It is deleted again; its last version is in `f71c2b7`. The file of the test was parsed again and again, with `oxc-parser` 0.164.0 and Node.js 26.15.1, and the exit codes were counted:

| Where                                                                                                             | Processor                 | Crashes, all with `0xC00000FD` | `0xC0000005` |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------ | ------------ |
| Here, on Windows 10                                                                                               | Ryzen 5 3550H             | 100                            | 0            |
| CI, `mode=debugger`, [52726495830](https://github.com/laden-st/repo-intel/actions/runs/52726495830) for `8df3e6d` | AMD EPYC 9V45             | 200                            | 0            |
| CI, `mode=plain`, [52729061221](https://github.com/laden-st/repo-intel/actions/runs/52729061221) for `f71c2b7`    | Intel Xeon Platinum 8573C | 1000                           | 0            |

Both runs in CI had the image `win25-vs2026` 20261213.340.1, the same version as the attempt that failed. Of the 100 here, 61 were with the exact file and no debugger; the others varied the depth, the environment, the path or the way to call the parser, or had a debugger. In CI, the debugger recorded five crashes in detail: each was a write
at `parser.win32-x64-msvc.node+0x118E94`, on the main thread, 11 to 12 KB above `StackLimit`, so at the end of the stack.

**The first run of `publish.yml`** is [52513028721](https://github.com/laden-st/repo-intel/actions/runs/52513028721) of 2026-12-29, for the tag `v0.2.0`. All three jobs passed at the first attempt: "Build and test" on Linux with 443 pass, 0 fail, 10 skipped and 7 of 7 in `pnpm test:package`, "Stage on npm" with OIDC, and "Draft the release on GitHub".

The run for step A is [52497896694](https://github.com/laden-st/repo-intel/actions/runs/52497896694) of 2026-12-29, for `141d362`. All five checks passed, macOS at the second attempt: for the first, GitHub had no machine within 15 minutes and cancelled that check before its first step. On Linux, 443 tests passed,
0 failed and 10 were skipped, on Windows it was 417, 0 and 36, and the browsers passed all 72 scenarios. The numbers of macOS were not looked up. Compared with the table below, there are 13 more tests in web and 4 more scenarios.

The run before it, [52489610267](https://github.com/laden-st/repo-intel/actions/runs/52489610267) for `99219b8`, passed with the numbers of the table, macOS at the second attempt for the same reason.

The run for 0.1.0 is [52287158135](https://github.com/laden-st/repo-intel/actions/runs/52287158135) of 2026-12-28, for `d39408c`, with Node.js 26.15.1. All five checks passed, the one on macOS at the second attempt: for the first, GitHub had no machine. It was the same in the run before it,
[52270003315](https://github.com/laden-st/repo-intel/actions/runs/52270003315) for `912dc83`. The first green one was [52254218460](https://github.com/laden-st/repo-intel/actions/runs/52254218460) for `75d7c79`. All these had the same numbers:

| Check                                                              | Linux (Ubuntu 26.04)                                   | Windows (Server 2025)                                  | macOS 26 (arm64)                                       |
| ------------------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------ |
| `pnpm typecheck`, `pnpm lint`                                      | exit 0                                                 | exit 0                                                 | exit 0                                                 |
| Tests: core, cli, mcp, server, web                                 | 299 + 47 + 30 + 34 + 20 = 430 pass, 0 fail, 10 skipped | 298 + 33 + 25 + 28 + 20 = 404 pass, 0 fail, 36 skipped | 296 + 47 + 30 + 34 + 20 = 427 pass, 0 fail, 13 skipped |
| 26 tests with signals: 14 in cli, 5 in mcp, 6 in server, 1 in core | pass                                                   | skipped                                                | pass                                                   |
| No look outside of the repository                                  | pass, with `strace`                                    | pass, with a pipe                                      | skipped                                                |
| `pnpm test:package`: 7 tests                                       | pass                                                   | pass                                                   | pass                                                   |
| Browsers: 8 scenarios, 2 ways to serve                             | Chromium, Firefox and WebKit: 48 pass                  | not a part of it                                       | not a part of it                                       |

`pnpm audit` knows no vulnerability. The cache of pnpm was found on all three systems.

- **Two races on Windows, both in the tests and older than `db5ddb3`.** They failed the run for `db5ddb3` and did not show in the two before. Nothing in `src` was changed for them. Since `75d7c79` the tests are
  changed, and both passed in CI: on Windows `watch.test.ts` has 12 pass, 0 fail, 3 skipped, and `resolve.test.ts` 37 pass, 0 fail, 1 skipped. Three green runs do not prove much, since the old tests passed there in two of three runs, too.
  - `watch.test.ts`, "does not react to what makes no difference": `-shm` and `-wal` were left next to the index. The test itself makes them if it reads the index when the update is over, since a read-only connection does not
    remove them. Now it waits for the result of the update, stops, looks at the directory, and only then reads the index. With a reader that was made slow, the old test failed here just like in CI, and the new one passes.
  - `resolve.test.ts`, "a change in tsconfig.json, or in a file it extends": two quick writes of the same length to `config/base.json`, and the import still led to the first target. Of such a file only the stat data counts (ADR 12), and
    it was probably the same; the log does not say. The second text is longer now. With equal times, the old test failed here just like in CI, and the new one passes. For a user the limit stays as ADR 12 has it.
- **Not fixed, seen once here on a busy machine and never in CI:** the same test of `watch` can fail with "1 updates too many". `rest()` in `watch.test.ts` takes 1.2 s without a result for the end, but an update can take longer.
- **`watch` on macOS:** "does not react to what makes no difference" saw one update too many, in both runs that reached it before `db5ddb3`. The system reported a write to `README.md` and `types.d.ts` as if both were new, which
  costs an update that finds nothing. `tree-watcher.ts` stays as it is, because a file that is really new looks the same (ADR 44). For these two files the test now allows one update on macOS, and still none for
  what is left out. So changed, it passed there in all four runs since, as did the other 14 tests of `watch.test.ts`. On Linux all 15 pass as well.
- **Firefox on Linux:** in the first of the six runs, [52145374431](https://github.com/laden-st/repo-intel/actions/runs/52145374431), `page.goto` gave up after 15 s in both attempts, each time in another scenario with `serve --ui`.
  It happened a third time in the first attempt of [53151426895](https://github.com/laden-st/repo-intel/actions/runs/53151426895). The cause is not known, and nothing was fixed. What is known, and how the cases were counted, is in [Open risks](#open-risks).

## What the planning phase found

Tried with throwaway repositories outside of this one, `oxc-resolver` 11.25.1 and a local named pipe. What M0 settled is left
out; the numbers are those of Checkpoint 0.

1. Links to the outside were followed before they were refused. Settled in M1.
2. **The TypeScript 7 that is installed can build the packages:** `tsc` with `rewriteRelativeImportExtensions` emitted
   core without an error, so no build tool is needed. Used in M3. The other packages need an explicit `rootDir`. Careful: with a
   wrong `rootDir`, `tsc` wrote its output next to the sources, in spite of `--outDir`. It happened in this phase, and
   those 104 files were removed.
3. More can be checked on this machine than assumed. Used in M2.
4. CI could not run, because the repository had no remote. Settled on 2026-12-27. `actionlint` is still not installed.
5. There was no `LICENSE` file. Settled in M3.

## Milestones

| Milestone                  | Goal                                                          | Done when                                                                                                         |
| -------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **M0** Close 7D-1 (done)   | The findings on 7D-1, small debts                             | 0 visits to the pipe for all dotted specifiers; no file outside; docs true                                        |
| **M1** Links, port (done)  | No link of a repository leads to the outside, not even a look | 0 visits for every link scenario, or the rest is listed in ADR 11; scans at most 15 % slower                      |
| **M2** CI, browsers (done) | What was never run is run                                     | Signals pass on Linux; the page works in three browsers; the workflow is ready                                    |
| **M3** One program (done)  | `repo-intel serve --ui` and `mcp`, installable                | The packed tarball works in an empty directory: index, search, serve, mcp                                         |
| **M4** Features (done)     | `jsconfig`, CommonJS, k-hop, watch, git diff, configuration   | Each feature has tests and a run on a real repository                                                             |
| **M5** Acceptance (done)   | Everything together                                           | All scenarios (CLI, HTTP, MCP, browser) pass on Windows and Linux; what is not verified is listed for the release |

### M4: features

Two checkpoints, because a commit with six features cannot be reviewed.

- **M4a, the index (done):** `jsconfig.json`, `module.exports` and `exports.x` in CommonJS, k-hop focus in the graph, limits for
  drawing that count imports as well and files that are not indexed separately. One change of `INDEXER_VERSION` for all.
- **M4b, the workflow (done):** `watch`, impact of a `git diff`, an optional configuration file.
- **Risks:** `watch` must not react to `.repo-intel` nor run next to a reindex. `git` in a repository that is not
  trusted can start programs through its configuration (`core.fsmonitor`, `diff.external`), which has to be switched off
  for each call. The configuration can only leave out more files: it never touches the deny list, the network or the
  language model.
- **Agents:** one fresh review for each checkpoint.

### M5: acceptance (done)

All scenarios on Windows and Linux, monorepos that are installed and built (npm, yarn, bun, pnpm, made by ourselves),
a last pass over README and ADRs, the list of what is not verified. A fresh reviewer goes through README from the first
command on. No agents otherwise.

## Versions, schema and limits

| Item                 | Plan                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `INDEXER_VERSION`    | `"9"` since 2026-12-31, released with 0.2.1; `"8"` in 0.1.0 and 0.2.0                      |
| Schema               | Stays at version 3. Nothing planned needs a column                                         |
| Port                 | 4783 since M1 (ADR 36)                                                                     |
| `MAX_FILE_BYTES`     | Stays at 2 MiB. No finding speaks against it, and the 60 s limit for a file is tuned to it |
| `MAX_RESOURCE_CHARS` | Stays at 1,000,000 on purpose                                                              |
| Dependencies         | `playwright` 1.63.0 since M2. Nothing else                                                 |
| Our own              | 0.2.1, in `core/src/version.ts`, released on 2027-01-01                                    |

## Where things can be checked

| Here, on Windows 10                                         | Here, in WSL2                          | Only in GitHub Actions or by hand              |
| ----------------------------------------------------------- | -------------------------------------- | ---------------------------------------------- |
| All checks; pipes and links; CLI, HTTP and MCP as processes | `SIGINT`, `SIGTERM`, exit codes        | macOS                                          |
| Chromium, Edge, Firefox and Playwright's WebKit             | File names that differ only in case    | Safari itself; the workflow file               |
| `explain_with_llm` against a local server                   | `\` as an ordinary character of a name | A real language model, with a key of the owner |
| The package, installed from its tarball                     | The package, installed on Linux        | A screen reader                                |

## Decisions of the owner

| Needed  | Question                       | Recommendation                                                                                            |
| ------- | ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| settled | Will there be a GitHub remote? | Yes, a public one since 2026-12-27, see [What CI has shown](#what-ci-has-shown)                           |
| settled | When is the package published? | 0.1.0 on 2026-12-28, 0.2.0 on 2026-12-29 and 0.2.1 on 2027-01-01, see [To publish 0.2.1](#to-publish-021) |
| settled | How is it published?           | Staged by a workflow and approved by the owner, since 0.2.0 (ADR 48)                                      |

## Open risks

- **Low priority: the parser once ended with `0xC0000005` on Windows, and nobody knows why.** It happened in CI on 2026-12-29, in the first attempt of [52508877337](https://github.com/laden-st/repo-intel/actions/runs/52508877337) for `14b98d3`, at `crash.test.ts:50`. That is 1 of the 15 times that the check on Windows
  ran up to `7477ea1`. `index` treats both codes the same and goes on without the file.
  - **What was tried:** 0 of 100 crashes here and 0 of 1200 in CI had this code, see [What CI has shown](#what-ci-has-shown). From the 1000 without a debugger, it is rarer than about 0.3 % under these conditions, with a confidence of 95 %. The idea that the debugger hid a frequent failure was not confirmed.
  - **What is left:** it may be the same stack overflow, reported in another way, or a rare memory error in the native parser or in Node.js. Neither is proven or ruled out. Unlike the test, the runs in CI started `child.ts` without the command line and without the other tests next to it.
  - **What stays:** the assertion at `crash.test.ts:50` is as strict as before. Do not write the failure off as a flaky test, and do not just allow the second code there.
  - **What could help:** `oxc-parser` 0.165.1 does not fix the overflow. [oxc-project/oxc#28929](https://github.com/oxc-project/oxc/pull/28929) would limit the depth; then the test needs another way to crash the parser. On 2026-12-30 it was still open, in conflict with
    the main branch and not updated since 2026-11-06, so do not wait for it. The second test in `crash.test.ts` now prints the exit codes of its three crashes; in the run for `7477ea1`, all were `0xC00000FD`. It does not check them, so look there for a `0xC0000005`.
- **A race in `signals.test.ts` on a fast macOS runner,** in the tests and not in the program. Fixed locally in [step B](#step-b-of-the-reliability-work), but not yet confirmed on macOS. In the first attempt of [52943257082](https://github.com/laden-st/repo-intel/actions/runs/52943257082), for `4855b41`, all 1,500 files were stored before the signal came, and each of the three tests was over after 0.7 s. The weak spots of [M2](#m2-done) had foreseen it.
  - **What failed:** "watch ends with 0 in the first scan" (`signals.test.ts:84`) with `SIGINT` to the command and to its group, with "1501 files were stored", and "a second Ctrl+C does not wait for the process that scans" (`signals.test.ts:103`), which did not find that process any more. All three passed in the third attempt and in the run for `aeb7dbc`.
  - **What was done:** the process that scans is held until the signal comes, in `cli` and in `server`. All 20 tests of both files passed on Linux in WSL. CI on Linux and macOS has not run them yet. Do not make the checks weaker.
- **Firefox on Linux sometimes hangs in `page.goto`,** in the browser tests in CI, probably because of a bug in Playwright. The wait for `load` ends after 15 s, so far only with `serve --ui`.
  - **How often:** 3 times in 208, up to `8d79a49`. The 18 runs of `ci.yml` have 27 attempts, but in 7 of them the browsers were not started again and only the old result is shown, which leaves 20. In 8 of these, Firefox ran 8 scenarios with `serve --ui`, and since `141d362` it was 12, in 12: 64 + 144 = 208.
  - **Where:** "the graph can show only what is around a file" and "a file that is clicked in the graph is explained", in the two attempts of [52145374431](https://github.com/laden-st/repo-intel/actions/runs/52145374431), and "type-only imports are left out until they are asked for", in the first attempt of [53151426895](https://github.com/laden-st/repo-intel/actions/runs/53151426895).
  - **What the third case has shown,** the first with the notes of `e2e/page.ts`: the server answered every request with 200, and none was left without an end. The page asked the API and started the worker of ELK. The last event came at 1852 ms, and then nothing until the limit. `navigated to`, `domcontentloaded` and `load` are all missing.
    So it was not the server that hung. The events of the navigation never reached the test; whether Firefox or Playwright lost them, the notes do not say.
  - **The probable cause:** [microsoft/playwright#42731](https://github.com/microsoft/playwright/issues/42731), "Firefox page.goto never resolves on the first navigation to a page with COOP same-origin". It is about Playwright 1.63.0 with Firefox 155.0, which are used here. Our server sends `Cross-Origin-Opener-Policy: same-origin`, `vite preview` does not, and every scenario begins in a new browser.
    This is not proven: the hang was not reproduced here, and the messages between Playwright and Firefox were not recorded.
  - **What is left:** the issue is closed, and the fix is in Playwright 1.64.0. `playwright` was not updated; that needs a yes of the owner. Neither a longer limit nor a second try would help, and the header stays.
  - **What does not prove much:** all three times, the scenarios of Chromium still ran next to it. With `vite preview`, Firefox never hung in as many scenarios, but these nearly always began after Chromium had finished. That the page of 0.2.1 loaded at once in phase 3b is a single case.
- The figures from earlier sessions (1,819 restored links, 156 of 365 files, 22 minutes of embedding, 1 s for 20
  searches) were not measured again: the monorepos are not on this machine where it was searched for them.
- `oxc-resolver` is trusted in the points that were tried with 11.25.1, see the weak spots of M1.
