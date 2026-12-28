# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). How the work went is in [docs/PROGRESS.md](docs/PROGRESS.md), and the reasons for the design are in
[docs/DECISIONS.md](docs/DECISIONS.md).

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

[0.1.0]: https://github.com/laden-st/repo-intel/releases/tag/v0.1.0
