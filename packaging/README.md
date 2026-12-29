# @laden-st/repo-intel

Local, offline-first index of a TypeScript/JavaScript repository. It answers questions about the code on the command line, for
MCP clients such as Claude Code or an editor, and in the browser: search by words and by meaning, imports and what depends on them,
cycles, and what a change can affect.

**Full User Guide:** [English](https://github.com/laden-st/repo-intel/blob/main/docs/GUIDE.md) |
[Русский](https://github.com/laden-st/repo-intel/blob/main/docs/GUIDE.ru.md)

## Quick start

Needs Node.js 26.15.1 or newer, and about 500 MB for its dependencies.

```sh
node -v                                      # must print v26.15.1 or newer
npm install --global --ignore-scripts @laden-st/repo-intel
cd /home/me/shop                             # your repository
repo-intel index                             # the first time, it downloads a model of about 23 MB
repo-intel serve --ui                        # http://127.0.0.1:4783, until Ctrl+C
```

To connect Claude Code, run this in the same directory, with the absolute path of your repository:

```sh
claude mcp add --transport stdio repo-intel -- repo-intel mcp --repo /home/me/shop
```

On Windows, `repo-intel` and this Node.js have to be in the `PATH` of Claude Code; if not, see
[Windows](https://github.com/laden-st/repo-intel/blob/main/docs/GUIDE.md#windows) in the guide. `repo-intel --help` lists everything
else, such as `search`, `impact`, `watch` and `diff`. `--repo <path>` names another repository than the current directory.

## What it is not

- **No call graph and no type checker.** It knows which file imports which names, not who calls a function.
- **Only TypeScript and JavaScript,** and one repository for each index.
- **No service for a team.** The server is for this machine only and has no login.

## Installation

Without `--global`, or with `pnpm add --ignore-scripts @laden-st/repo-intel`, it goes into a project. Run it there with
`npx repo-intel` (npm) or `pnpm exec repo-intel` (pnpm).

- **`--ignore-scripts`**, with npm as well as with pnpm: two dependencies have scripts that are not needed, and on Linux one of
  them would download libraries for graphics cards.
- **The command is called `repo-intel`.** `@metaframelabs/repo-intelligence` and `@ekaone/repo-intel` are other projects that install a
  command of the same name, so only one of the three can be installed globally.

## Other MCP clients

They are typically configured like this, after `index` has run:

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

- **The web UI** starts with files and folders to begin at if more than 100 files are indexed. Type-only imports are left out until you
  tick their box, and Search and Symbols show examples.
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
