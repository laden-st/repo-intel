# @laden-st/repo-intel

Local, offline-first index of a TypeScript/JavaScript repository. It answers questions about the code from the
command line, for MCP clients such as Claude Code or an editor, and in the browser.

Needs Node.js 26.15.1 or newer, and about 500 MB for its dependencies. Install it with `--ignore-scripts`, with npm as well
as with pnpm: two dependencies have scripts that are not needed, and on Linux one of them would download libraries for
graphics cards.

It is not published on npm yet, so it is installed from its `.tgz`. Once it is, `@laden-st/repo-intel` takes the place of the path:

```sh
npm install --global --ignore-scripts <path to the .tgz>
```

The command is called `repo-intel`:

```sh
repo-intel index --repo <path>              # scan, then embed what is new
repo-intel watch --repo <path>              # the same after every change, until Ctrl+C
repo-intel search "user name" --repo <path>
repo-intel diff --base main --repo <path>   # what the changes of a branch can affect
repo-intel serve --ui --repo <path>         # http://127.0.0.1:4783
repo-intel --help                           # everything else
```

- **The index** is `<path>/.repo-intel/index.db` and holds the source code of the repository. Only `index`, `watch` and the
  button Reindex in the web UI change it.
- **An optional `repo-intel.json`** at the root of a repository leaves out files, and can do nothing else:
  `{ "exclude": ["packages/legacy/"] }`, with the patterns of `.gitignore`.
- **The network:** `index` and `watch` download an embedding model of about 23 MB from huggingface.co on first use, to search
  by meaning. `search` does it too, if the index has embeddings and the model is not there. `--no-vectors` does without.
  Nothing else uses the network, except for the MCP tool `explain_with_llm`,
  which needs a key of yours: see `repo-intel mcp --help`.
- **The server** listens on `127.0.0.1` only. There is no login: every program on this machine can use it.

An MCP client is typically configured like this:

```json
{
  "mcpServers": {
    "repo-intel": { "command": "repo-intel", "args": ["mcp", "--repo", "<path>"] }
  }
}
```

If the client does not find the command, which can happen on Windows, name the program itself: `node`, with the path of
`lib/cli/src/index.js` in this package as the first argument.

The license is MIT. The web UI contains libraries of others, among them `elkjs` under the EPL-2.0: see
`THIRD_PARTY_NOTICES`.
