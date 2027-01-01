# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). How the work went is in [docs/PROGRESS.md](docs/PROGRESS.md), and the reasons for the design are in
[docs/DECISIONS.md](docs/DECISIONS.md).

## [0.2.1] - 2027-01-01

One fix for repositories that are made to hold up the scan. The commands, the HTTP API, MCP and the web UI are the same as in 0.2.0.

### Fixed

- **A package in `extends` of a `tsconfig.json` could hold up the scan** (denial of service). If it had two links to its own directory, or named that directory in different case where case does not matter, a file with imports took
  60 seconds and was left out as timed out. Many entries in `extends` that led to the same long chain of packages were slow too. Nothing outside of the repository was read. Now a `tsconfig.json` with a package that comes back to
  itself like this is reported as one that could not be loaded, its path aliases are not applied, and the files themselves are indexed ([ADR 11](docs/DECISIONS.md)). A long chain is followed only once, and only up to a limit.
- **Files that an older version left out for this reason are parsed again.** For that, the version of the indexer went from `"8"` to `"9"`, so the first `index` after the update parses every file once. Pieces of code that come out
  the same keep their vectors. The files that had timed out are cut anew.

### Known limitations

- **Those of [0.2.0](https://github.com/laden-st/repo-intel/releases/tag/v0.2.0)** are still there. The [guide](docs/GUIDE.md#what-has-not-been-tested) lists what has not been tested.
- **The warning about such a `tsconfig.json` can come late.** If the index was made by an older version, `index` and `status` show it only after a file is added, removed or renamed, or a configuration changes. Imports are
  resolved correctly before that too, and a new index has the warning at once.
- **On Windows, the parser once ended with `0xC0000005`** instead of the usual code of a stack overflow, in a test in CI. It did not happen again in more than 1200 crashes made on purpose, and the cause is not known. `index` goes on
  without the file in both cases.

## [0.2.0] - 2026-12-29

The web UI is easier to begin with, above all in a larger repository. Nothing changes for the command line, the HTTP API and MCP.

### Changed

- **Type-only imports are off by default in the web UI.** They do not exist at runtime, and with them the graph had more lines and more cycles. One box, `Type-only imports`, turns them on for the graph, the cycles and the
  inspector. The defaults of the commands, the API and MCP are the same as before, so `repo-intel impact` can count more files than the inspector until the box is ticked.
- **The quick start comes first** in the README, and both guides begin with one now.

### Added

- **A screen `Start here`** instead of the full graph if more than 100 files are indexed. It lists files that nothing imports, the most used files and the largest folders. A click on a file opens what is within 1 import of it, and
  `Show full graph` draws everything, unless that is too much to draw. `Type-only imports` is on this screen too.
- **Examples in `Search` and `Symbols`:** both explain what can be typed, and offer up to 3 examples that have a result. They are looked for when the view is opened for the first time, and never by meaning, so that does not load
  the embedding model.
- **What the graph leaves out is said:** the number of files without imports, a message for an empty index, and one for a selected file that is not in the graph, with the button `Show type-only imports`.
- **Releases from GitHub Actions:** `.github/workflows/publish.yml` builds and tests the package, stages it on npm without a token (OIDC) and drafts the release on GitHub. Both become public only when the owner approves them
  ([ADR 48](docs/DECISIONS.md)). Before this release, the workflow had only been tried locally.

### Known limitations

- **Those of [0.1.0](https://github.com/laden-st/repo-intel/releases/tag/v0.1.0)** are still there.
- **Not tested,** among other things: the new screen in a real repository with thousands of files, only with generated ones, and an installation from the npm registry on Linux and macOS, with pnpm, or into a project. The
  [guide](docs/GUIDE.md#what-has-not-been-tested) has the list for the whole program.

## [0.1.0] - 2026-12-28

The first release: the package `@laden-st/repo-intel` with the command `repo-intel`. The details are in the [user guide](docs/GUIDE.md), also [in Russian](docs/GUIDE.ru.md).

### Added

- **An index** of the TypeScript and JavaScript files of one repository, in a local SQLite database. `index` parses only what has changed, and `watch` does the same after every change.
- **Search** by words, by parts of identifiers and, with a local embedding model of about 23 MB, by meaning.
- **Imports:** `deps`, `dependents`, `impact`, `cycles`, and `export` for the declaration behind a chain of re-exports. They understand path aliases of `tsconfig.json` and `jsconfig.json`,
  packages of a monorepo that is not built, and CommonJS.
- **`diff`:** every file that the changes since a commit can affect.
- **An MCP server** over stdio (`mcp`) and HTTP (`serve`), with six tools that only read and two resources.
- **An HTTP API and a web UI** (`serve --ui`) with the import graph, search and symbols.
- **`explain_with_llm`,** an optional MCP tool that asks a language model of your choice and checks whether the lines that it cites exist. It is off until you configure it.
- **`repo-intel.json`,** which can leave files out of the index.

### Security

- Only the download of the embedding model and `explain_with_llm` use the network, and `--offline` forbids both. There is no telemetry.
- `.env*`, key files, `node_modules` and the like are never indexed, and no setting changes that. Paths and links that lead out of the repository are refused.
- The server listens on `127.0.0.1` only and refuses requests of websites.
- Code of the repository is never run. The parser works in a child process, and `diff` does not use the git settings of the repository.

### Known limitations

- **It needs Node.js 26.15.1 or newer** and does not check that itself. Earlier versions of Node.js 26 have a critical vulnerability in `JSON.parse()` (CVE-2026-143945).
- **Install it with `--ignore-scripts`.** `onnxruntime-node` and `protobufjs` have install scripts that are not needed. On Linux, the first one would download libraries for graphics cards.
- **Other packages have the same command.** `@metaframelabs/repo-intelligence` and `@ekaone/repo-intel` install a `repo-intel` too, so only one of the three can be installed globally.
- **The server has no login.** Every program on the same machine can use it.
- **`elkjs` in the web UI is under the EPL-2.0,** not the MIT license. Its license text and the address of its source are in `THIRD_PARTY_NOTICES` of the package.
- **On macOS, `watch` can start an update that finds nothing,** because FSEvents can report a write to an existing file as a new file.
- **A file that a `tsconfig.json` extends** under another name, such as `config/base.json`, is compared only by size and timestamps. Two quick edits of the same length can go unnoticed (ADR 12).
- **Not tested,** among other things: Safari and the released versions of Firefox and Edge, a screen reader, Bun, network shares, and real projects with thousands of files. The
  [guide](docs/GUIDE.md#what-has-not-been-tested) has the whole list.

[0.2.1]: https://github.com/laden-st/repo-intel/releases/tag/v0.2.1
[0.2.0]: https://github.com/laden-st/repo-intel/releases/tag/v0.2.0
[0.1.0]: https://github.com/laden-st/repo-intel/releases/tag/v0.1.0
