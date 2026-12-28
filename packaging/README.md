# @laden-st/repo-intel

Local, offline-first index of a TypeScript/JavaScript repository. It answers questions about the code on the command line, for
MCP clients such as Claude Code or an editor, and in the browser: search by words and by meaning, imports and what depends on them,
cycles, and what a change can affect.

**Full User Guide:** [English](https://github.com/laden-st/repo-intel/blob/main/docs/GUIDE.md) |
[Русский](https://github.com/laden-st/repo-intel/blob/main/docs/GUIDE.ru.md)

## Installation

Needs Node.js 26.15.1 or newer, and about 500 MB for its dependencies.

```sh
npm install --global --ignore-scripts @laden-st/repo-intel
```

Without `--global`, or with `pnpm add --ignore-scripts @laden-st/repo-intel`, it goes into a project. Run it there with
`npx repo-intel` (npm) or `pnpm exec repo-intel` (pnpm).

- **`--ignore-scripts`**, with npm as well as with pnpm: two dependencies have scripts that are not needed, and on Linux one of
  them would download libraries for graphics cards.
- **The command is called `repo-intel`.** `@metaframelabs/repo-intelligence` and `@ekaone/repo-intel` are other projects that install a
  command of the same name, so only one of the three can be installed globally.

## Quick start

```sh
repo-intel --version
repo-intel index --repo <path>              # scan, then embed what is new
repo-intel search "user name" --repo <path>
repo-intel serve --ui --repo <path>         # http://127.0.0.1:4783, until Ctrl+C
repo-intel --help                           # everything else, such as watch, diff and impact
```

An MCP client is typically configured like this, after `index` has run:

```json
{
  "mcpServers": {
    "repo-intel": { "command": "repo-intel", "args": ["mcp", "--repo", "<path>"] }
  }
}
```

If the client does not find the command, which can happen on Windows, name the program itself: `node`, with the path of
`lib/cli/src/index.js` in this package as the first argument.

## Good to know

- **The index** is `<path>/.repo-intel/index.db` and holds the source code of the repository. Only `index`, `watch` and the
  button Reindex in the web UI change it.
- **An optional `repo-intel.json`** at the root of a repository leaves out files, and can do nothing else:
  `{ "exclude": ["packages/legacy/"] }`, with the patterns of `.gitignore`.
- **The network:** `index` and `watch` download an embedding model of about 23 MB from huggingface.co on first use, to search
  by meaning. `search` does it too, if the index has embeddings and the model is not there. `--no-vectors` does without.
  Nothing else uses the network, except for the MCP tool `explain_with_llm`,
  which needs a key of yours: see `repo-intel mcp --help`.
- **The server** listens on `127.0.0.1` only. There is no login: every program on this machine can use it.

## License

MIT. The web UI contains libraries of others, among them `elkjs` under the EPL-2.0: see `THIRD_PARTY_NOTICES` in this package.
