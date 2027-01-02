# repo-intel: user guide

Русская версия: [GUIDE.ru.md](GUIDE.ru.md).

This guide covers version 0.2.1. It starts with the installation and ends with every option, error and limit. For a short overview, see the
[README](../README.md). For the reasons behind the design, see the [decision records](DECISIONS.md), quoted here as "ADR 12" and so on.

If you only want to try it, the [quick start](#quick-start-5-minutes) is enough.

## Contents

[Quick start (5 minutes)](#quick-start-5-minutes), and then:

1. [Overview, and what has not been tested](#1-overview-and-what-has-not-been-tested)
2. [Requirements and installation](#2-requirements-and-installation)
3. [First five minutes](#3-first-five-minutes)
4. [How the index works](#4-how-the-index-works)
5. [What is indexed, and `repo-intel.json`](#5-what-is-indexed-and-repo-inteljson)
6. [Command line reference](#6-command-line-reference): [`index`](#index), [`watch`](#watch), [`status`](#status), [`search`](#search), [`symbol`](#symbol),
   [`deps`](#deps), [`dependents`](#dependents), [`impact`](#impact), [`diff`](#diff), [`cycles`](#cycles), [`export`](#export), [`cite`](#cite), [`serve`](#serve), [`mcp`](#mcp)
7. [Imports, monorepos, CommonJS and the graph](#7-imports-monorepos-commonjs-and-the-graph)
8. [Search and the embedding model](#8-search-and-the-embedding-model)
9. [Keeping the index fresh with `watch`](#9-keeping-the-index-fresh-with-watch)
10. [What a change can affect: `diff`](#10-what-a-change-can-affect-diff)
11. [The HTTP server and the web UI](#11-the-http-server-and-the-web-ui)
12. [The MCP server and its clients](#12-the-mcp-server-and-its-clients)
13. [Answers of a language model: `explain_with_llm`](#13-answers-of-a-language-model-explain_with_llm)
14. [Network, privacy and security](#14-network-privacy-and-security)
15. [Troubleshooting](#15-troubleshooting)
16. [Updating, rebuilding and removing](#16-updating-rebuilding-and-removing)

## Quick start (5 minutes)

1. **Check Node.js.** It has to be 26.15.1 or newer:

   ```sh
   node -v
   ```

2. **Install the program,** about 500 MB with its dependencies. Why `--ignore-scripts`, and other ways to install it: [Requirements and installation](#2-requirements-and-installation).

   ```sh
   npm install --global --ignore-scripts @laden-st/repo-intel
   ```

3. **Make the index** in the directory of your repository. The first run downloads a model of about 23 MB, to search by meaning. With `--no-vectors` it does not, and is much faster.

   ```sh
   cd /home/me/shop
   repo-intel index
   ```

4. **Look at it in the browser,** at <http://127.0.0.1:4783>. Ctrl+C ends the server.

   ```sh
   repo-intel serve --ui
   ```

5. **Connect Claude Code,** if you use it. Run this in the same directory, in another terminal, with the absolute path of your repository:

   ```sh
   claude mcp add --transport stdio repo-intel -- repo-intel mcp --repo /home/me/shop
   ```

   On Windows, `repo-intel` and the right Node.js have to be in the `PATH` that Claude Code was started with. If they are not, see [Windows](#windows).

What to do next: [First five minutes](#3-first-five-minutes) shows the commands with their output, [Claude Code](#claude-code) has the details of the connection, and there are [other clients](#12-the-mcp-server-and-its-clients) too.

## 1. Overview, and what has not been tested

`repo-intel` reads the TypeScript and JavaScript files of one repository and stores what it finds in a local SQLite database, the index. From then on it answers
questions from that index:

| Question                                      | Command              | MCP tool             |
| --------------------------------------------- | -------------------- | -------------------- |
| Where is something done?                      | `search`             | `search_code`        |
| Where is this name declared?                  | `symbol`             | `find_symbol`        |
| What does this file import, what imports it?  | `deps`, `dependents` | `trace_dependencies` |
| Which files can a change in this file affect? | `impact`             | `trace_dependencies` |
| Which files can all my changes affect?        | `diff`               | none                 |
| Which files import each other?                | `cycles`             | `find_cycles`        |
| What is behind this export of a barrel file?  | `export`             | `resolve_export`     |
| Do the lines exist that somebody cites?       | `cite`               | none                 |

The same index can be used in four ways: on the [command line](#6-command-line-reference), through an [HTTP API](#http-routes), in the browser with the
[web UI](#the-web-ui), and by an [MCP client](#12-the-mcp-server-and-its-clients).

### What it is not

- **No call graph.** It knows which file imports which names from which file. It does not know who calls a function, and has no "find all references".
- **Only TypeScript and JavaScript.** Files of other languages are counted, not indexed. Of JSON files, only those that decide how imports resolve are read, such as
  `tsconfig.json` and `package.json`.
- **No type checking.** It parses files one by one and never runs the TypeScript compiler.
- **One repository per index.** `--repo` is the directory that you name, by default the current one. It does not look for the root of a repository
  in the directories above.
- **No login.** The server of `serve` listens on `127.0.0.1` only, and every program on this machine can use it.
- **No changes to your code.** It writes the index, the cache of the model and temporary files, and nothing else.

### What has not been tested

The automated tests run on Linux, Windows and macOS. What is listed here was not tried at all, or only as far as it says. The other trials were made in December 2026 and January 2027: by hand on Windows 10, and those on Ubuntu and macOS that are named below by a script on machines of GitHub:

- **An MCP client in daily use.** Claude Code 2.1.233 called the five tools that need no language model and read `repo-intel://status`, over stdio, in one run of `claude -p` on a small project. All
  answers were right. Not tried: working with it for longer, whether an assistant chooses the right tool by itself, tool calls over HTTP from Claude Code, and Claude Desktop, VS Code or another editor.
- **Other language models than one of DeepSeek.** `explain_with_llm` was called once with `deepseek-flash`, and [it worked](#13-answers-of-a-language-model-explain_with_llm). Not tried: other
  services, errors of a real service, long answers, and a call from Claude Code.
- **Some ways to install from the npm registry.** These were tried, all with Node.js 26.15.1, npm 11.21.3 and `--ignore-scripts`:
  - **0.2.0 on Windows 10:** `npm install --global` worked, and so did `npm install` into an empty directory. There `npm audit signatures` confirmed the signatures of all 57 packages and the attestations of 25, `index --offline` made vectors with a model that was in the cache already,
    `search` was hybrid, `mcp` answered over stdio with the five tools that need no language model, and the page of `serve --ui` worked in Chromium.
  - **0.2.1 on Windows 10, Ubuntu 26.04 (x64) and macOS 26 (arm64),** on 1 January 2027, with `npm install` into an empty directory. `npm audit signatures` confirmed the signatures of all 57 packages and the attestations of 25 on Windows, and of all 58 and of 26 on Ubuntu and macOS.
    `--version`, `index` with the download of the model, and `status` worked: vectors were available (sqlite-vec v0.1.9), and no chunk was left without one. `search` was hybrid.
  - **MCP with 0.2.1,** on the same three systems, called by a script and not by an assistant. Over stdio, the five tools that need no language model and `repo-intel://status` answered, nothing else was written to stdout, and the process ended with exit code 0. Over HTTP, `/mcp` answered with 200, and with 202 to a
    notification; a `GET` was refused with 405, and a request from a foreign origin with 403. Ctrl+C, or `SIGINT` on Ubuntu and macOS, ended `serve --ui` with exit code 0 and left the port free.
  - **The page of 0.2.1** worked without an error in Chromium 153 and WebKit 26.6 on Windows 10, and in Firefox 155.0 on Ubuntu, all three as Playwright ships them.
  - **The fix of 0.2.1:** a repository whose package in `extends` has two links to its own directory was indexed in 0.4 seconds on all three systems, with a warning about the `tsconfig.json`, and the import in it was resolved.
  - **Not tried from the registry:** a global installation of 0.2.1, pnpm (it was used only with a package built from the repository), an installation into an existing project, Linux on arm64 or with musl (Alpine), macOS on Intel, the page in a browser on macOS, and `explain_with_llm`. A global installation with pnpm was not tried at all.
- **The download of the model under difficult conditions.** The installed package loaded all 5 files, 23.69 MB, into an empty cache. With indexing 23 files, that took 30 and 19.8 seconds in two trials on Windows 10, 4.8 seconds on Ubuntu 26.04 (x64) and 5.6 seconds on macOS 26 (arm64).
  Not tried: a proxy, and a connection that breaks off.
- **Real projects with Yarn Plug'n'Play, and Bun.** Small monorepos were made for the test and installed with the real Yarn 1, 2 and 4, with Plug'n'Play and so without `node_modules`. Imports between their packages led to the
  sources. The layouts of Bun, and of Yarn with `node_modules`, were only made by hand.
- **Real projects with thousands of files.** In a real one with 545 files, in TypeScript and React, `deps` and `impact` agreed with TypeScript 4.8.4 for all of them, apart from imports of
  `.svg` files, which TypeScript does not resolve. `diff` and `watch` were also tried with 3000 generated files. Not tried: running out of inotify watches on Linux.
- **Network shares.**
- **Safari and the released versions of Firefox and Edge.** The page was tested in Chromium, Firefox and WebKit as Playwright ships them.
- **A screen reader.** The page has names and roles for it, but nobody has listened to it.

## 2. Requirements and installation

### Requirements

- **Node.js 26.15.1 or newer.** Earlier versions of Node.js 26 have a critical vulnerability in `JSON.parse()`, CVE-2026-143945. The program itself does not check the
  version, so do it yourself with `node -v`.
- **About 500 MB of disk space** for the package with its dependencies. Measured on Windows with npm, it was 502 MB. Of that, `onnxruntime-node` takes 288 MB and
  `onnxruntime-web` 141 MB. Both belong to the runtime of the embedding model, and are installed even if you never use embeddings. `repo-intel` itself takes 2.8 MB.
- **About 23 MB** for the embedding model, once for all repositories, unless you use `--no-vectors`.
- **git** only for the command `diff`.
- **pnpm 11** only to build the package from the repository.

### Install the package

Globally or in a project, with one of these:

```sh
npm install --global --ignore-scripts @laden-st/repo-intel     # for all projects, then: repo-intel --version
npm install --ignore-scripts @laden-st/repo-intel              # in a project, then: npx repo-intel --version
pnpm add --ignore-scripts @laden-st/repo-intel                 # in a project, then: pnpm exec repo-intel --version
```

The check has to print this:

```text
repo-intel 0.2.1
```

> **Use the runner of the package manager that did the installation.** On Windows, `npx repo-intel` fails with `Cannot find module` in a project where pnpm installed the package,
> because the two disagree about how a command is started. `pnpm exec repo-intel` works there.

### Why `--ignore-scripts`

Two dependencies, `onnxruntime-node` and `protobufjs`, have install scripts that `repo-intel` does not need. On Linux, the script of the first one would download libraries for
graphics cards (CUDA).

- **npm 11,** which comes with Node.js 26.15.1, runs these scripts unless you forbid it.
- **pnpm 11** does not run them, but ends with an error, although everything was installed. `pnpm exec` then fails in the same way:

  ```text
  [ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: onnxruntime-node@1.30.0, protobufjs@7.6.6
  ```

  Install it again with `--ignore-scripts`, or forbid both scripts for good in the `pnpm-workspace.yaml` of your project, as this repository does:

  ```yaml
  allowBuilds:
    onnxruntime-node: false
    protobufjs: false
  ```

### Another package with the same command

Two other projects on npm also install a command called `repo-intel`: `@metaframelabs/repo-intelligence` and `@ekaone/repo-intel`. They have nothing to do with this one.
**Only one of the three can be installed globally.** If `repo-intel --version` prints anything but `repo-intel 0.2.1`, you have probably started another one.

Ways around it:

- Install this package in a project and use `npx repo-intel` (npm) or `pnpm exec repo-intel` (pnpm).
- Start the file directly. This works anywhere, and is also the best way for [MCP clients on Windows](#windows):

  ```sh
  node <directory>/node_modules/@laden-st/repo-intel/lib/cli/src/index.js --version
  ```

### Build the package from source

In a checkout of the repository, with pnpm 11:

```sh
pnpm install
pnpm build
cd dist/npm
pnpm pack
```

This makes `laden-st-repo-intel-0.2.1.tgz` in `dist/npm`. In the [commands above](#install-the-package), the path of this file takes the place of `@laden-st/repo-intel`.

### Run it from a checkout

Node.js runs the TypeScript files of this repository directly, so nothing has to be built:

```sh
pnpm install
node packages/cli/src/index.ts --version
node packages/cli/src/index.ts index --repo <path>
```

At the root of the checkout, `pnpm --silent repo-intel <command>` is the same. Only `serve --ui` needs `pnpm build` first, because the page has to be built.

In the rest of this guide, `repo-intel` stands for whichever of these ways you use.

### Licenses

`repo-intel` is under the [MIT license](../LICENSE). The web UI contains other libraries. Most are under the MIT license, and `elkjs` is under the EPL-2.0. The build writes their
license texts into the file `THIRD_PARTY_NOTICES` of the package. You find it next to `lib` in the installed package, not in the repository.

## 3. First five minutes

The output below comes from the small project in [`fixtures/sample-ts-repo`](../fixtures/sample-ts-repo/README.md), copied to a directory of its own and committed to a new git repository.
You can do the same, or use a repository of yours. Run the commands in its root, or add `--repo <path>` to each.

### Step 1: make the index

```sh
repo-intel index
```

```text
Indexed 23 files in 0.6 s: 23 added, 0 changed, 0 removed, 23 parsed
Skipped: 4 denied (--json lists them)
Embedded 38 chunks
```

The first run downloads the embedding model, about 23 MB, from huggingface.co. It says so before it starts. The model makes it possible to search by meaning. If you do not want that:

| Command                         | What happens                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `repo-intel index`              | Scans, downloads the model if it is not there, and embeds the code                                       |
| `repo-intel index --offline`    | Scans, and embeds only if the model is there already. Never uses the network                             |
| `repo-intel index --no-vectors` | Scans only. Search then works by words, and everything else works as usual. This is also the fastest way |

Embedding is the slow part: about 75 ms for each piece of code on a laptop processor (Ryzen 5 3550H), so about 3 minutes for 2,200 pieces. You can stop it with Ctrl+C.
The next `index` goes on from there.

### Step 2: see what is in it

```sh
repo-intel status
```

```text
Files: 23, symbols: 28, imports: 26, exports: 44
Chunks: 38, not embedded: 0
Vectors: Xenova/all-MiniLM-L6-v2@751bff37182d3f1213fa05d7196b954e230abad9 (q8, 384)
Schema version: 3
```

Files that could not be parsed and configurations that could not be loaded would be listed here too.

### Step 3: find something

By words, parts of names or meaning:

```sh
repo-intel search "user name" --limit 2
```

```text
src/types.ts:1-4  User  [both]
    export interface User {
      id: number;
      name: string;
    }

src/features/user-service.ts:6-13  UserService  [both]

      add(user: User): number {
        this.users.set(user.id, { ...user, name: capitalizeDefault(user.name) });
        return sum(this.users.size, 0);
      }
    }
```

By the name of a declaration, or how it starts:

```sh
repo-intel symbol add
```

```text
src/features/report.ts:9  method  add( label: string, value: number, ): this  (in Report)
src/features/user-service.ts:9  method  add(user: User): number  (in UserService)
src/utils/math.ts:1  function  export function add(a: number, b: number): number
```

### Step 4: follow the imports

```sh
repo-intel deps src/features/user-service.ts        # what it imports
repo-intel dependents src/utils/math.ts             # what imports it
repo-intel impact src/utils/math.ts                 # everything that a change in it can affect
```

```text
1  src/features/esm-style.ts
1  src/utils/index.ts
2  src/features/user-service.ts
2  src/index.ts
```

The number is the distance: `1` imports the file directly, `2` imports one of those, and so on.

```sh
repo-intel cycles                                   # files that import each other
repo-intel export src/index.ts add                  # where an export really comes from
repo-intel cite src/utils/math.ts:1-3               # whether these lines exist
```

```text
src/index.ts:2  *
src/utils/index.ts:2  *
src/utils/math.ts:1  add
-> src/utils/math.ts:1-3  export function add(a: number, b: number): number
```

This is the output of `export`: two barrel files pass `add` on with `export *`, and the last line has the declaration.

If you have changed something and not committed it yet, ask what that can affect:

```sh
repo-intel index
repo-intel diff
```

### Step 5: keep it running

In one terminal, keep the index up to date while you work:

```sh
repo-intel watch
```

In a second one, open the web UI at <http://127.0.0.1:4783>:

```sh
repo-intel serve --ui
```

With more than 100 indexed files, the page begins with a few places to start reading, and with fewer it shows the graph at once: see [The web UI](#the-web-ui).

Or let an MCP client start `repo-intel mcp`: see [The MCP server and its clients](#12-the-mcp-server-and-its-clients). Ctrl+C ends each of them.

## 4. How the index works

### Where it is

The index is `<repo>/.repo-intel/index.db`, a SQLite database. Next to it are:

| File                           | What it is                                                           |
| ------------------------------ | -------------------------------------------------------------------- |
| `index.db-wal`, `index.db-shm` | Files of SQLite (it runs in WAL mode). They belong to the database   |
| `index.db-lock`                | An empty file, by which only one program at a time updates the index |
| `.gitignore`                   | Has `*` in it, so that git ignores the whole directory               |

**The index holds the source code of the repository**, cut into pieces. Treat it like the code itself when you copy or share it.

`--db <path>` puts the index somewhere else. Then:

- Every other command, `serve` and `mcp` need the same `--db`.
- No `.gitignore` is written. If the place is inside a repository, ignore it yourself.
- Use one file for each repository. An `index` of another repository would replace what is in it.

### Who changes it, and who only reads

| Changes the index                                                      | Only reads it                      |
| ---------------------------------------------------------------------- | ---------------------------------- |
| `index`, `watch`, `POST /api/reindex` (the button Reindex of the page) | All other commands, `serve`, `mcp` |

The programs that only read never create an index. Without one they end with 1:

```text
error: There is no index at <repo>/.repo-intel/index.db. Run "repo-intel index" first
```

### One update at a time

An update locks the index. Reading goes on in the meantime. If a second update wants to start:

| Program             | What it does                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `index`             | Fails at once: `The index is being updated by another program. Try again when that has finished` (exit code 1) |
| `watch`             | Says `Another program is updating the index. Waiting until it has finished`, and tries again every second      |
| `POST /api/reindex` | Answers with status 409 and the code `REINDEX_RUNNING`                                                         |

The system frees the lock when a process ends, however it ends. There is never a stale lock to delete.

### What a second `index` does

Only what is necessary. For each source file, in this order:

1. Size and timestamps are the same as last time: the file is not opened. The timestamps have to be at least 2 seconds older than the last read, since quick
   edits can leave them unchanged.
2. The content is the same (SHA-256): it is not parsed.
3. Otherwise it is parsed, and its symbols, imports, exports and pieces for search are replaced.

Files that are gone, or that are left out now, are removed from the index. Without changes, this takes about half a second for a small repository.

**Imports are resolved again, all of them,** when a file came, went or was renamed, or when a JSON file, the `pnpm-workspace.yaml` or the `repo-intel.json` at the root changed. This is done
from the database, without parsing. What a package manager puts into `node_modules` does not count by itself: if you have installed something and imports still look
wrong, they will be right after the next change of the files.

### The scan runs in a process of its own

Some files crash the parser, for example code that is nested thousands of levels deep. Others could keep it busy for ever. So the scan runs in a child process, which can be replaced:

- **A crash:** the file is marked with `Parser crashed (native stack overflow or fatal error)`, and the scan goes on with the next one.
- **No result for a file within 60 seconds:** it is marked with `Indexing timed out (no result within the time limit)`.
- Marked files are left alone until they change. Their text can still be found by words. `status` lists them.
- **After 50 crashes or 5 timeouts** in one run, `index` ends with 1. Those files are marked, so run it again to go on.
- **No progress for 60 seconds between files** ends it with 1 too.

### Files with syntax errors

If the parser gives up on a file, it has no symbols, imports or exports in the index. Its text is still there for `search`. After smaller errors, the parser can go on, and then nothing is missing. The
message appears when the file is parsed, and in `status` until it is repaired:

```text
Not parsed: src/broken.ts: Expected `}` but found `EOF`
```

The exit code of `index` is 0 all the same.

### Versions of the index

The index has two versions: the schema of the database (now 3) and the version of the indexer (now 9, not shown). After an update of `repo-intel`:

- **A new indexer version:** the next `index` parses every file once. Pieces of code that come out the same keep their embeddings.
- **An older schema:** `index` and `watch` migrate the database. Until then, all others say `The index has schema version X, but 3 is needed: index the repository again`.
- **An older program with a newer index** is refused: `Index schema version X is newer than the supported version 3`.

### Repairing and deleting it

While nothing uses it, you can delete `.repo-intel` at any time. The next `index` makes it new, including all embeddings. On Windows, the files cannot be deleted while a `serve` or `mcp` has them open.

`index` refuses to work with files that it cannot have made itself, because SQLite could be led to other places by them:

- `<path> is a link. Remove it, or choose another place with --db`
- `<path> is not from this program. Delete …`

### An index that comes with a repository

A repository of somebody else can contain a `.repo-intel` that they have made. Its answers can be wrong on purpose. **Delete it and run `index` yourself** before you trust anything it says.

## 5. What is indexed, and `repo-intel.json`

### Indexed files

| Extension             | Language in filters |
| --------------------- | ------------------- |
| `.ts`, `.mts`, `.cts` | `typescript`        |
| `.tsx`                | `tsx`               |
| `.js`, `.mjs`, `.cjs` | `javascript`        |
| `.jsx`                | `jsx`               |

JSX in a `.js` file is accepted. All other files are only counted (`unsupported` in the JSON output), and so are the declaration files `*.d.ts`, `*.d.mts` and `*.d.cts`.
An import can still lead to such a file: `dependents src/data.json` works if an indexed file imports it.

### Never indexed, whatever you set

These names are denied in any letter case and at any depth. No setting changes that. They are refused as arguments too, with `Path is never indexed or returned`.

| What                   | Names                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------ |
| Directories            | `node_modules`, `dist`, `.git`, `.repo-intel`                                        |
| Files with credentials | `.npmrc`, `.netrc`, `_netrc`, `.pypirc`, `.git-credentials`                          |
| Starting with          | `.env`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`                                 |
| Ending with            | `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `.kdbx`, `.asc`, `.gpg` |

- The rule goes by the name alone. So `.env.example`, a source file named `.environment.ts`, and a directory `dist` with code that somebody wrote by hand are left out as well.
- On Windows, dots and spaces at the end of a name are dropped before the check, because Windows drops them too: `dist.` is `dist`.

### Left out by rules

- **`.gitignore`:** all of them inside the repository, with the deepest one deciding, as in git. Letter case is ignored except on Linux. Not read are `.git/info/exclude`, your global gitignore and
  those in directories above the root. A committed file that a pattern matches is left out too.
- **`repo-intel.json`:** see [below](#repo-inteljson).
- **Symlinks and junctions:** the scan never follows them.
- **A directory with a `.gitignore` that cannot be read** or is over 1 MiB is skipped as a whole. If that is the root, the scan fails.

### Left out because of the content

| Reason        | Rule                                                                     |
| ------------- | ------------------------------------------------------------------------ |
| `too-large`   | Over 2 MiB                                                               |
| `binary`      | A NUL byte in the first 8000 bytes                                       |
| `minified`    | The average line is longer than 300 characters                           |
| `private-key` | It contains a private key: a PEM or PGP header, followed by key material |

`index --json` lists everything that was skipped, with the reason. Others are `denied`, `ignored`, `symlink`, `unreadable` (the system refused to read it, and what the index knew about it stays), and
`unsupported-name` (a name with a backslash on Linux or macOS).

### Paths that you type

A path as an argument, an HTTP parameter or an input of an MCP tool goes through the same check. It can have `/` or `\`, and be relative to the repository or absolute inside of it.

| Code           | Message                             | When                                                                                                                            |
| -------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID`      | `Invalid path`                      | Empty, the root itself, a NUL character, a loop of links; on Windows a colon that is not part of a drive, such as `.env::$DATA` |
| `OUTSIDE_ROOT` | `Path is outside the repository`    | It leads out, also as a network path (`\\server\share`) or through a link                                                       |
| `DENIED`       | `Path is never indexed or returned` | One of the names above, also behind a link or a short name of Windows such as `ENV~1`                                           |
| `NOT_FOUND`    | `Path does not exist`               | Nothing is there                                                                                                                |
| `NOT_INDEXED`  | `Path is not in the index`          | The file is there, but the index does not know it                                                                               |

Links in a path or behind an import are followed as long as they stay in the repository, 40 for each path at most. Each link is read and its target checked before anything opens it.
Device paths of Windows (`\\?\`, `\??\`) and targets with `..` after a name count as outside.

### `repo-intel.json`

Some committed files are not worth an index: generated code, old packages, test data. An optional file `repo-intel.json` at the root of the repository leaves them out:

```json
{
  "exclude": ["packages/legacy/", "**/__fixtures__/", "*.generated.ts"]
}
```

- `exclude` is the only key. Any other one is an error, so that nobody takes a setting for one that has an effect. `{}` is valid.
- The patterns have the syntax of `.gitignore`. Use `/` between names on every system. Letter case is ignored except on Linux.
- **It can only leave out more.** It is asked after the denied names and `.gitignore`, and cannot bring anything back.
- Files that a new pattern matches are removed at the next scan. They come back when the pattern is gone.
- An import of a file that is left out still leads there, so `dependents` of it works.
- `index --json` marks what it has left out with `"reason": "ignored", "detail": "repo-intel.json"`.
- Limits: 64 KiB for the file, 1000 patterns.

If the file has a mistake, the scan fails and the index stays as it was. Going on would index more than you asked for:

| Message                                                                    | What is wrong                                                                    |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `repo-intel.json is not valid JSON`                                        | A syntax error. Comments and commas at the end are not allowed                   |
| `repo-intel.json: exclude 0 starts with "!", but can only leave out files` | Exceptions with `!` are not possible. `0` is the position in the list, from zero |
| `repo-intel.json: exclude 0 starts with "#", which would be a comment`     | `.gitignore` would pass over this pattern                                        |
| `repo-intel.json: exclude 0 has a "\". Separate names with "/"`            | A backslash, or a control character                                              |
| `repo-intel.json: exclude 0 has "." or ".." as a name and never matches`   | For example `./src/` or `../x`. Leave out the `./`                               |
| `repo-intel.json: exclude 0 is empty`                                      | An empty pattern                                                                 |
| `repo-intel.json: Unrecognized key: "x"`                                   | Only `exclude` is known                                                          |
| `repo-intel.json: exclude Invalid input: expected array, received string`  | The patterns have to be in a list                                                |
| `repo-intel.json is a link that is not followed`                           | The link leads out of the repository, or nowhere                                 |
| `repo-intel.json is not a file`, `repo-intel.json is too large: <n> bytes` | A directory of this name, or more than 64 KiB                                    |

`watch` treats a mistake differently: it ends only if it is there from the start. Later it says `The index was not updated: …`, and tries again after the next change.

**Yarn:** a repository that commits the files of Plug'n'Play has generated code in it: `.pnp.cjs` and sometimes `.pnp.loader.mjs` from Yarn 4, `.pnp.js` from Yarn 1 and 2. In the index, it can push your own code
down in the search results. `.yarn/` can hold code of others even without Plug'n'Play, such as `.yarn/sdks` for editors. Leave out both:

```json
{ "exclude": [".pnp.*", ".yarn/"] }
```

## 6. Command line reference

```text
repo-intel <command> [options]
```

`repo-intel --help` lists the commands, and `repo-intel <command> --help` the options of one.

### Common options

All commands have them except `serve` and `mcp`, which have [options of their own](#serve):

| Option          | Default                       | Meaning                                              |
| --------------- | ----------------------------- | ---------------------------------------------------- |
| `--repo <path>` | `.`                           | The repository. Any directory; only `diff` needs git |
| `--db <path>`   | `<repo>/.repo-intel/index.db` | The index, if it is somewhere else                   |
| `--json`        | off                           | Print the result as JSON                             |
| `-h`, `--help`  | –                             | Show the help of the command                         |

Instead of a command, there are `--help` or `-h`, and `--version` or `-V`. They only count as the first argument: `repo-intel index -V` is an error.

### How options are read

- `--limit 5` and `--limit=5` are the same.
- An unknown option, a missing value or a wrong number of arguments is an error with the exit code 2.
- If an option is given twice, the last one counts. Only `--cors-origin` of `serve` collects all of them.
- **An argument that starts with `-`** has to stand last, after `--`: `repo-intel search --limit 5 -- --repo`.
- **Two kinds of paths:** the values of `--repo`, `--db` and `--cache-dir` are relative to the current directory. The arguments `<path>` and the filter `--path` are relative to the repository, wherever
  you are.

### Output

- **stdout has only the result.** Progress, warnings and errors go to stderr, and errors start with `error: `. So `repo-intel deps src/a.ts --json > deps.json` is safe.
- **`--json`** prints one document, checked against its schema in [`contracts.ts`](../packages/core/src/contracts.ts). `watch --json` prints one document for each update, each on one line.
- **Lines and columns** start at 1.
- **Control characters and direction marks** from the repository are shown as `\u202e` and the like. So a file cannot change your terminal, or make code look like something else.
- **A reader that stops early,** such as `head`, ends a command with 0 and without an error. If nobody reads stderr any more, the commands go on. `serve` also goes on without stdout.

### Exit codes

| Code | Meaning                                                                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Done. Also if nothing was found, if some files could not be parsed or embedded, and when `watch`, `serve` or `mcp` end after the first Ctrl+C                        |
| 1    | Failed: no index, a path was refused, the index is busy, the port is taken, `repo-intel.json` has a mistake. `cite` also returns it for a citation that is not valid |
| 2    | The command line is wrong. All commands but `serve` and `mcp` add `error: Run "repo-intel --help" for the usage.`                                                    |
| 130  | Interrupted: `index` or `diff` after Ctrl+C, and `serve` or `mcp` after a second one while they are stopping                                                         |

### Ctrl+C

`index`, `watch`, `diff`, `serve` and `mcp` stop in an orderly way after the first Ctrl+C (or `SIGTERM`). What `index` has finished is kept, and the next run goes on from there.

A second Ctrl+C ends the program at once. That does no harm to the index, but can leave a directory in the temporary directory of the system:

| Directory           | What is in it                         | Who removes it                                                 |
| ------------------- | ------------------------------------- | -------------------------------------------------------------- |
| `repo-intel-scan-*` | Notes on which file was being parsed  | An `index` that runs a week or more later                      |
| `repo-intel-git-*`  | Names of branches and tags, by `diff` | Nobody. [Delete it yourself](#left-over-temporary-directories) |

### `index`

Scans the repository, brings the index up to date, and embeds what is new.

```sh
repo-intel index [options]
```

| Option               | Default                      | Meaning                                                                 |
| -------------------- | ---------------------------- | ----------------------------------------------------------------------- |
| `--no-vectors`       | off                          | Embed nothing and do not load the model. Embeddings that are there stay |
| `--offline`          | off                          | Never download the model. If it is there, it is used                    |
| `--cache-dir <path>` | `~/.cache/repo-intel/models` | Where the model is kept                                                 |
| `--batch-size <n>`   | 8                            | Pieces to embed at a time, 1 to 256. More is not faster on a processor  |

```sh
repo-intel index --repo ~/work/shop
repo-intel index --no-vectors --json > index.json
```

The output can have these lines:

| Line                                                  | Meaning                                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| `Indexed 23 files in 0.6 s: …`                        | Files in the index now, and what this run has changed                            |
| `Not parsed: <path>: <message>`                       | A syntax error, a crash or a timeout. See [here](#files-with-syntax-errors)      |
| `Warning: <path>: <message>`                          | A `tsconfig.json` or the list of packages could not be used                      |
| `Skipped: 4 denied, 2 ignored (--json lists them)`    | What was left out, by reason                                                     |
| `Embedded 38 chunks`                                  | Pieces that have an embedding now                                                |
| `Search works by words only for what is not embedded` | Embedding failed. stderr says why: `Not all chunks have been embedded: <reason>` |

If embedding takes more than 5 seconds, stderr shows how far it is:

```text
Embedded 64 of 569 chunks, about 41 s left. If it is stopped, the next run goes on from there
```

**A failure to embed is no failure of `index`.** The exit code is 0, since the index is complete for everything else. A script that needs embeddings has to look at `embedError` in the JSON output.

JSON fields:

| Field        | Contents                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scan`       | The counts `indexed`, `added`, `changed`, `unchanged`, `removed`, `hashed`, `parsed`, `unsupported`; the lists `parseErrors`, `skipped`, `warnings`; `durationMs` |
| `restarts`   | How often the scan was started again after a crash or a timeout                                                                                                   |
| `vectors`    | `{"vectorMode": "available", "version": …}` or `{"vectorMode": "unavailable", "reason": …}`: whether `sqlite-vec` works on this machine                           |
| `embed`      | `null`, or the counts `embedded`, `skipped`, `discarded` and `pending`, and `reset`: whether embeddings of another model were dropped                             |
| `embedError` | `null`, or why embedding failed                                                                                                                                   |

### `watch`

Does the same as `index` after every change, until Ctrl+C. It has the same options.

```sh
repo-intel watch [options]
```

It prints the result of the first update, and after that only updates that have changed something. With `--json`, each result is one line. How it behaves on each system is in
[Keeping the index fresh](#9-keeping-the-index-fresh-with-watch).

### `status`

Shows what the index holds, and what is broken. It has only the common options.

```sh
repo-intel status
```

| Line                                           | Meaning                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `Files: …, symbols: …, imports: …, exports: …` | Counts                                                                                                 |
| `Chunks: 39, not embedded: 7`                  | Pieces for search. The second number is what `index` still has to embed                                |
| `Vectors: …`                                   | The model of the embeddings, `none yet`, or `not available: <reason>` if `sqlite-vec` cannot be loaded |
| `Schema version: 3`                            | See [Versions of the index](#versions-of-the-index)                                                    |
| `Not parsed: <path>: <message>`                | One line for each file with a syntax error                                                             |
| `Could not be loaded: <path>`                  | A `tsconfig.json`, `jsconfig.json` or list of packages that could not be used                          |

JSON fields: `schemaVersion`, `vectors`, `embeddingSpace` (`null`, or `model`, `dimensions`, `dtype`), `files`, `symbols`, `imports`, `exports`, `chunks`, `pendingChunks`, `parseErrors`, `brokenConfigs`.

### `search`

Finds pieces of code by words and, if the index has embeddings, by meaning.

```sh
repo-intel search [options] <query>
```

| Option                       | Default                      | Meaning                                                           |
| ---------------------------- | ---------------------------- | ----------------------------------------------------------------- |
| `--limit <n>`                | 10                           | Number of hits, 1 to 100                                          |
| `--path <prefix>`            | –                            | Only files whose path starts with this text, such as `src/utils/` |
| `--lang <language>`          | –                            | Only `typescript`, `tsx`, `javascript` or `jsx`                   |
| `--fts-only`, `--no-vectors` | off                          | Search by words only. Both mean the same                          |
| `--offline`                  | off                          | Never download the model                                          |
| `--cache-dir <path>`         | `~/.cache/repo-intel/models` | Where the model is kept                                           |

```sh
repo-intel search "where are links refused" --path src/ --limit 5
repo-intel search getUserName --fts-only
```

- Put a query of several words in quotes. It counts as one argument.
- `--path` is the start of a path, not a pattern: `src/util` also finds `src/utilities.ts`. End it with `/` for one directory.
- Each hit has the lines, the symbol and what has found it: `[fts]` by words, `[vector]` by meaning, `[both]`. Up to 6 lines of the code follow.
- If you wanted a search by meaning and did not get one, stderr says why: `Searched by words only: <reason>`. The [reasons are listed here](#when-search-works-by-words-only).

JSON:

```json
{
  "mode": "hybrid",
  "hits": [
    {
      "path": "src/types.ts",
      "startLine": 1,
      "endLine": 4,
      "symbolName": "User",
      "score": 0.03278688524590164,
      "matchedBy": "both",
      "snippet": "export interface User {\n  id: number;\n  name: string;\n}"
    }
  ]
}
```

`mode` is `hybrid` or `fts-only`, the second with a `vectorReason`. `symbolName` can be `null`.

### `symbol`

Finds declarations by name, or by the start of a name.

```sh
repo-intel symbol [options] <query>
```

| Option        | Default | Meaning                     |
| ------------- | ------- | --------------------------- |
| `--limit <n>` | 50      | Number of symbols, 1 to 500 |

The case of the letters A to Z is ignored. Exact matches come first, then those with another case, then longer names. Each line has the place, the kind, the signature and, for members, the class or
namespace.

JSON: a list of objects with `path`, `name`, `kind`, `exported`, `parentName`, `signature`, `doc` (the text of the JSDoc comment), `startLine`, `endLine`, `startCol`, `endCol`. `kind` is one of `function`,
`class`, `method`, `interface`, `type`, `enum`, `const`, `variable`, or `default` for an `export default` without a name. What counts as a symbol is [explained here](#symbols).

### `deps`

Lists what a file imports, in the order of the source.

```sh
repo-intel deps [--no-type-only] <path>
```

`--no-type-only` leaves out imports that are erased at compile time, such as `import type`.

```text
2  @app/types -> src/types.ts  (type only)
4  @utils -> src/utils/index.ts
2  node:path -> builtin
3  zod -> external
9  `./locales/${lang}.ts` -> unresolved
```

The number is the line. After the arrow is the file or, if there is none, [what became of the import](#where-an-import-leads).

JSON: a list of objects with `specifier`, `kind` (`static`, `dynamic`, `require` or `reexport`), `isTypeOnly`, `importedNames` (`*` for all), `line`, `endLine`, `resolution`, and `path`, which is `null`
unless `resolution` is `resolved`.

The file has to be indexed. For a JSON file, `deps` says `Path is not in the index`.

### `dependents`

Lists every import that leads to a file.

```sh
repo-intel dependents [--no-type-only] <path>
```

```text
src/features/esm-style.ts:2  ../utils/math.js
src/utils/index.ts:2  ./math
src/utils/index.ts:4  ./math
```

A file that imports it twice is listed twice. The file itself can be one that is not indexed, such as JSON, if an indexed file imports it. The JSON fields are those of `deps` without `resolution`,
and `path` is the importing file.

### `impact`

Lists every file that a change in a file can affect: what imports it, what imports that, and so on.

```sh
repo-intel impact [--depth <n>] [--no-type-only] <path>
```

| Option           | Default  | Meaning                           |
| ---------------- | -------- | --------------------------------- |
| `--depth <n>`    | no limit | Follow at most this many imports  |
| `--no-type-only` | off      | Leave out imports that are erased |

Each line has the distance and the path, sorted by both. The file itself is not listed. JSON: a list of `{"path": …, "depth": …}`.

"Can affect" goes by files. If a file imports only one function from another, a change in any other function of that file counts too.

### `diff`

Lists every file that your changes since a commit can affect.

```sh
repo-intel diff [--base <commit>] [--depth <n>] [--no-type-only]
```

| Option            | Default  | Meaning                                                                                |
| ----------------- | -------- | -------------------------------------------------------------------------------------- |
| `--base <commit>` | `HEAD`   | A branch, tag or hash. Compares with the last commit that it has in common with `HEAD` |
| `--depth <n>`     | no limit | Follow at most this many imports                                                       |
| `--no-type-only`  | off      | Leave out imports that are erased                                                      |

```text
Changed since ff3d1bcd61:
D  src/features/heavy.ts
A  src/new.ts
M  src/utils/math.ts

Can be affected:
1  src/features/esm-style.ts
1  src/features/lazy.ts
1  src/utils/index.ts
2  src/features/user-service.ts
2  src/index.ts
```

`A` is added, `M` modified, `D` deleted. JSON: `base` (the full hash), `changed` (a list of `path`, `change` and `isKnown`), and `impacted` (`path` and `depth`). The details are in
[What a change can affect](#10-what-a-change-can-affect-diff).

### `cycles`

Finds groups of files that import each other, directly or through others.

```sh
repo-intel cycles [--include-type-only]
```

```text
src/cycle/a.ts  src/cycle/b.ts
```

One line is one group in which every file reaches every other. It is not one path around the circle: a large group can contain many. JSON: a list of `{"files": […]}`.

Mind the option: **type-only imports do not count here** unless you ask for them, because they are erased and cannot make a cycle at runtime. In `deps`, `dependents`, `impact` and `diff` it is the other way round:
they count unless you say `--no-type-only`.

### `export`

Follows an export through re-exports to the declaration.

```sh
repo-intel export <path> <name>
```

`<name>` is the name that the file exports, `default`, or `module.exports` for the whole of a CommonJS file. The exit code is 0 for every answer:

| Answer                               | JSON `status` | Meaning                                                                                  |
| ------------------------------------ | ------------- | ---------------------------------------------------------------------------------------- |
| Steps, then `-> path:1-3  signature` | `resolved`    | The declaration. `path#name` instead of lines means that there is no declaration to show |
| Steps, then `package zod`            | `external`    | It comes, or can come, from this package                                                 |
| `Ambiguous:` and a list              | `ambiguous`   | Several `export *` have different exports of this name, so the file exports none of them |
| `Not found`                          | `not-found`   | The file has no such export                                                              |

JSON fields for `resolved`: `steps`, `target`, `symbol` (as in `symbol`, or `null`), `isTypeOnly`. For `external`: `steps`, `specifier`. For `ambiguous`: `candidates`.

### `cite`

Checks whether lines exist that somebody has cited, for example a language model or a review.

```sh
repo-intel cite <citation>
```

The citation is `path:line` or `path:line-end`:

```text
$ repo-intel cite src/index.ts:1-3
valid: src/index.ts:1-3
$ repo-intel cite src/index.ts:900
not valid: Line 900 is after the last line, 6 (OUT_OF_RANGE)
```

The exit code is 0 if it is valid and 1 if not. It is checked against the index, not the disk, so the lines are those of the last update. It says that the lines exist, not that they say what is claimed.

| Code             | Meaning                                                         |
| ---------------- | --------------------------------------------------------------- |
| `INVALID_FORMAT` | Not `path:line` or `path:line-end`                              |
| `INVALID_PATH`   | Absolute, out of the repository, or with forbidden characters   |
| `DENIED`         | A name that is [never indexed](#never-indexed-whatever-you-set) |
| `NOT_INDEXED`    | The index does not have this file                               |
| `INVALID_RANGE`  | Starts before line 1, or ends before it starts                  |
| `OUT_OF_RANGE`   | Ends after the last line                                        |

JSON: `{"valid": true, "path": …, "startLine": …, "endLine": …}` or `{"valid": false, "code": …, "reason": …}`.

### `serve`

Serves the index over HTTP to programs on this machine, until Ctrl+C.

```sh
repo-intel serve [options]
```

| Option                | Default                       | Meaning                                                                                              |
| --------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| `--ui`                | off                           | Also serve the web UI                                                                                |
| `--port <n>`          | 4783                          | The port, 0 to 65535. `0` takes any free one                                                         |
| `--cors-origin <url>` | –                             | A web page on this machine that may use the server, such as `http://localhost:5173`. Can be repeated |
| `--repo <path>`       | `.`                           | The repository                                                                                       |
| `--db <path>`         | `<repo>/.repo-intel/index.db` | The index                                                                                            |
| `--no-vectors`        | off                           | Search by words only                                                                                 |
| `--offline`           | off                           | Never use the network. This turns off `explain_with_llm`, even with a key                            |
| `--cache-dir <path>`  | `~/.cache/repo-intel/models`  | Where the model is kept                                                                              |

There is no `--json`, and no way to listen on another address. The address is printed to stdout, everything else to stderr:

```text
http://127.0.0.1:4783
repo-intel serves /home/me/work/shop. MCP clients connect to http://127.0.0.1:4783/mcp
The web UI is at http://127.0.0.1:4783/
```

With `--port 0`, a script can read the address from stdout. The routes and the page are in [The HTTP server and the web UI](#11-the-http-server-and-the-web-ui).

### `mcp`

Serves the index to an MCP client over stdin and stdout. The client starts it; you do not run it by hand.

```sh
repo-intel mcp [options]
```

The options are `--repo`, `--db`, `--no-vectors`, `--offline` and `--cache-dir`, as for `serve`. It ends with 0 when the client closes the connection. See [The MCP server and its clients](#12-the-mcp-server-and-its-clients).

## 7. Imports, monorepos, CommonJS and the graph

### Where an import leads

Every import has one of four results:

| `resolution` | Meaning                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolved`   | A file of this repository. It can be one that is not indexed, such as JSON                                                                        |
| `builtin`    | A module of Node.js, such as `node:path`                                                                                                          |
| `external`   | A package from elsewhere, or a URL                                                                                                                |
| `unresolved` | A path or alias that leads nowhere, out of the repository or to a denied file, or a specifier that is computed at runtime, such as `` `./${x}` `` |

Only `resolved` imports are part of the graph.

### Extensions

An import of `./x.js` finds `x.ts` and `x.tsx` too, `./x.mjs` finds `x.mts`, and `./x.cjs` finds `x.cts`. This is how TypeScript projects write imports for Node.js.

### Path aliases

For each file, the closest `tsconfig.json` counts, or the closest `jsconfig.json`, looking up to the root of the repository. In a directory with both, it is the `tsconfig.json`. Used are `paths`, `baseUrl`, `rootDirs`,
`extends` and `references`.

- **If it cannot be loaded,** its directory has no aliases. Those of directories above do not take over, since they can belong to another project. The scan says so, if a file with imports depends on it:

  ```text
  Warning: src/ui/tsconfig.json: Could not be loaded; its path aliases are not applied
  ```

- **`extends` and `references` must stay in the repository.** If you index a part of a monorepo by itself and its `tsconfig.json` extends one above, it cannot be loaded. Index the root instead.
- **If `extends` names a file inside the repository that is not there,** there is no warning. The aliases that you expected from it are just missing.
- **A limit (ADR 12):** the content of `tsconfig*.json`, `jsconfig*.json` and `package.json` is compared at every scan. If `extends` leads to a file with another name, such as `config/base.json`, only its
  size and timestamps are. Two quick edits of the same length can then go unnoticed until something else changes.

### Monorepos

The packages are read from `pnpm-workspace.yaml` or else from `workspaces` in the `package.json` at the root. An import of a neighboring package leads to its **source**, whether anything is installed and built or not:

```text
1  @x/a -> packages/a/src/index.ts
```

- The `package.json` of that package names an entry, with `exports`, `module` or `main`. If that is in `dist`, the source that it is made from is taken: `dist/x` and `dist/src/x` stand for `src/x`.
- **Only `dist` is replaced.** An entry in `lib`, `build` or a similar directory is not. If there is no source for it, the import is `external`.
- If two packages have the same name, both are left out.
- If the list of packages is not understood, the scan says so: `Warning: pnpm-workspace.yaml: Could not be understood; imports between its packages are external`. It has to be a plain list of
  texts, which can have `*`, `**` and `!`.

The rules in detail are in ADR 35.

### CommonJS

For files without any `export`, assignments at the top level count as exports: `module.exports = …`, `module.exports.x = …` and `exports.x = …`. A `require("./x")` with a fixed text is an import, and
`module.exports = require("./x")` is a re-export.

Not seen, and so `Not found` for `export`:

- assignments in a function, an `if` or a `try`,
- `Object.assign(exports, …)` and `Object.defineProperty(exports, …)`,
- wrappers such as UMD.

### Symbols

A symbol is a declaration at the top level of a file, a method of a class, or a member of a namespace. A constant or property with a function as its value counts as a `function` or `method`. Declarations inside of functions are
not in the index.

There are no calls and no references. To find out who uses a function, take `dependents` of its file and look at the imported names in the JSON output, or `search` for its name.

### `export *`

- If two `export *` of a file have different exports of the same name, the file exports neither. That is a rule of the language, and the answer is `ambiguous`.
- If a name is not found in the files of the repository, but there is an `export *` from a package, it may come from there. The answer is `external`.

### Type-only imports

`import type`, `export type` and imports in which every name is marked with `type` are erased by the compiler.

| Where                                                       | Counted by default | To change it                  |
| ----------------------------------------------------------- | ------------------ | ----------------------------- |
| `deps`, `dependents`, `impact`, `diff`                      | yes                | `--no-type-only`              |
| `cycles`                                                    | **no**             | `--include-type-only`         |
| `/api/graph`, `/api/deps`, `/api/dependents`, `/api/impact` | yes                | `includeTypeOnly=false`       |
| `/api/cycles`                                               | **no**             | `includeTypeOnly=true`        |
| MCP `trace_dependencies`                                    | yes                | `"includeTypeOnly": false`    |
| MCP `find_cycles`                                           | **no**             | `"includeTypeOnly": true`     |
| MCP resource `repo-intel://graph`                           | yes                | –                             |
| The page: graph, cycles and inspector                       | **no**             | the box **Type-only imports** |

The page has one box for all of it. So until you tick it, the inspector can show fewer files than `repo-intel impact` or `dependents`, which count these imports unless you say `--no-type-only`.

## 8. Search and the embedding model

### What is searched

Each file is cut into pieces ("chunks") along its symbols: a function or an interface is one, a large class has one for each member, and small neighbors such as imports and constants share one. A piece has at most 1000
characters. Large functions are cut into windows of about 800.

### By words

- A word matches whole identifiers and their parts: `user name` finds `getUserName` and `user_name`.
- From 3 letters on, the start of a word is enough: `config` finds `configuration`.
- Letter case is ignored. One word of the query is enough for a hit; more of them rank higher.
- There are no operators. Quotes, `-` and `*` are passed over, and `AND` is a word like any other. So any text is a valid query. Only the first 32 terms count.
- A match in the name of a symbol weighs 8, in the path 3, in the text 1.

### By meaning

The query and every piece of code are turned into a vector of 384 numbers, and the closest ones by cosine distance are hits. This finds code that says the same in other words.

**It always finds something,** even if nothing fits. A hit with `[vector]` alone is a weak one. A list with nothing else means that the repository probably does not have what you look for.

### Both together

Both lists are combined by their ranks (reciprocal rank fusion, k = 60). What both have found comes first. The `score` only compares the hits of one search; it is no measure of quality.

### When search works by words only

The commands say so on stderr, and JSON, HTTP and MCP in `vectorReason`:

| Reason                                 | What to do                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `No chunk has been embedded yet`       | Run `index` without `--no-vectors`                                                 |
| `The search was made without vectors`  | You asked for it, with `--fts-only`, `--no-vectors` or `ftsOnly`                   |
| `The query could not be embedded: …`   | The model is missing or cannot be loaded. The rest of the message says why         |
| `The query is empty`                   | There is nothing to search for                                                     |
| `sqlite-vec failed to load: …`         | The extension for vectors does not work on this system. Everything else does       |
| `The index has vectors of …, not of …` | The index was made with another model. Run `index`: it drops them and embeds again |

If only a part of the pieces has embeddings, for example after Ctrl+C, the others are still found by words. `status` shows how many are left.

### The model

| Property | Value                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------------------- |
| Name     | `Xenova/all-MiniLM-L6-v2`, revision `751bff37182d3f1213fa05d7196b954e230abad9`                           |
| Variant  | `q8`, 384 dimensions                                                                                     |
| Runs on  | The processor, with `@huggingface/transformers` 4.3.2. No graphics card is used                          |
| Download | About 23 MB from huggingface.co, once                                                                    |
| Kept in  | `~/.cache/repo-intel/models`, for all repositories. On Windows it is `.cache` in your home directory too |

The model and its revision cannot be changed. All vectors of an index have to come from the same one.

**Who downloads it:**

| Program          | Downloads the model?                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| `index`, `watch` | Yes, if it is not there, unless you use `--offline` or `--no-vectors`                              |
| `search`         | Only if the index has embeddings and the model is gone, unless you use `--offline` or `--fts-only` |
| `serve`, `mcp`   | **Never**, not even for a reindex. They search by words then, and say why                          |
| All others       | Never. They do not need it                                                                         |

Before a download, stderr says `Downloading the embedding model, about 23 MB, from huggingface.co`. If the model is there, no request is made.

### A machine without network

Without embeddings, `--no-vectors` is all you need. To have them anyway, bring the model over:

1. On a machine with network, run `repo-intel index` once in any repository.
2. Copy `~/.cache/repo-intel/models` to the other machine, to the same place or any other.
3. There, run `repo-intel index --offline`, with `--cache-dir <path>` if it is in another place. `search`, `serve` and `mcp` need the same `--cache-dir`.

This is concluded from the code and has not been tried. The files that have to be there are, in `Xenova/all-MiniLM-L6-v2/751bff37182d3f1213fa05d7196b954e230abad9/`: `config.json`, `tokenizer.json`, `tokenizer_config.json` and
`onnx/model_quantized.onnx`.

If one is missing, `--offline` says so, and `index` goes on without embeddings:

```text
Not all chunks have been embedded: Xenova/all-MiniLM-L6-v2 is not in <dir>. Run "repo-intel index" once without --offline to download it.
```

### Your Hugging Face token

> **Warning:** if the environment variable `HF_TOKEN` or else `HF_ACCESS_TOKEN` is set, the library sends it to huggingface.co with the download. The model is public and needs no token. If you do not want that, clear the
> variable for the first `index`:

```sh
env -u HF_TOKEN -u HF_ACCESS_TOKEN repo-intel index                                        # Linux, macOS
```

```powershell
$env:HF_TOKEN = $null; $env:HF_ACCESS_TOKEN = $null; repo-intel index                      # PowerShell, for this window
```

## 9. Keeping the index fresh with `watch`

```sh
repo-intel watch
```

It runs an update without embeddings first, says `Watching <root> for changes`, then runs one with embeddings, and after that one after each change.

### When an update starts

- 0.2 seconds after the last change, so that a `git checkout` with many files is one update. If the changes do not stop, 2 seconds after the first one.
- After an update, it pauses for as long as that took, 2 seconds at most. So it never works all the time.
- **What counts as a change:** anything that appears, disappears or is renamed, and new content of source files, `*.json`, `.gitignore` and `pnpm-workspace.yaml`. What is denied or ignored does not count, nor does the
  index itself.

An update always looks at the whole repository. What the system reports only decides when to start.

### Code before embeddings

New code gets into the index before anything is embedded. If something changes while pieces are being embedded, that stops after the current batch, and goes on after the next scan. So `search` finds new code by words at once, and by
meaning a little later.

If the model cannot be loaded, `watch` says so once and goes on without it: `Going on without embedding anything, until this is started again`.

### When something goes wrong

| Situation                             | What `watch` does                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------- |
| The first update fails                | Ends with 1, like `index`                                                         |
| A later update fails                  | Says `The index was not updated: <reason>`, and tries again after the next change |
| Another program is updating the index | Waits, and tries again every second                                               |
| The repository is deleted or moved    | Ends with 1: `<root> does not exist any more`. It checks that every 5 seconds     |
| Ctrl+C                                | Says `Stopped` and ends with 0                                                    |

### Together with `serve` and `mcp`

There is no `serve --watch`. Run both next to each other, in two terminals. The servers see every update at once, without a restart. The same holds for a single `index`.

### Differences between systems

- **Linux:** each directory needs an inotify watch, and the system limits their number. If there are not enough, `watch` ends with an error that contains `ENOSPC`. Raise the limit:

  ```sh
  sudo sysctl fs.inotify.max_user_watches=524288                                             # until the next start
  echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-inotify.conf           # for good
  ```

- **WSL2:** nothing is reported for files below `/mnt`, that is, on the drives of Windows. `watch` starts there, but never notices a change. Keep the repository in the file system of Linux, or run `index` when you need it.
- **Network drives:** most of them report nothing either. This has not been tried.
- **macOS:** the system can report a write to an existing file as if the file were new. So saving a `README.md` can start an update that finds nothing. It costs half a second and does no harm.
- **Windows and macOS** watch the whole tree at once and have no such limit as Linux.

## 10. What a change can affect: `diff`

`diff` compares the files on your disk with a commit, and then asks the index what depends on the changed ones. Whether something is staged makes no difference.

```sh
repo-intel index                       # diff is as good as the index is up to date
repo-intel diff                        # what is not committed
repo-intel diff --base main            # everything of this branch
repo-intel diff --base HEAD~2          # the last two commits, and what is not committed
```

With `--base main`, the comparison is with the last commit that `main` and `HEAD` have in common. What others did on `main` since then does not count.

### What `--base` can be

A branch, a tag or a hash, also with `~2` or `^` at the end. Not possible are ranges (`a..b`), `commit:path`, `@{…}`, `^{…}`, spaces, wildcards, and names that start with `-` or `^`. The answer is then
`Not the name of a commit: "a..b"`.

### What counts as changed

- Source files, and other files that an indexed file imports, such as JSON.
- **New files count only once they are indexed.** Run `index` first, or keep `watch` running.
- Line ends of Windows instead of those of Unix are no change.
- **Deleted files:** once the index has forgotten the file, relative imports that lead nowhere now still tell who imported it. Imports through an alias (`@app/x`) do not, so those files are missing in the answer.
- If the index does not know a changed file at all, its line says `(not in the index: what depends on it is not known)`. That is not the same as "nothing depends on it". In JSON, `isKnown` is `false`.
- Files of Git LFS, or with a `working-tree-encoding`, always count as changed, because the commit has something else than the disk.

### What it needs

- **git,** found through `PATH`. Only absolute entries outside of the repository count, so that a repository cannot bring a `git` of its own. The lowest version that works has not been determined.
- **`--repo` has to be the top directory of a working tree.** In a directory below it, `diff` says `… is not the top directory of a git working tree`.

It works with linked working trees (`git worktree`), sparse checkouts, repositories with SHA-256, the reftable format, and shallow clones, provided that the common commit is there. It does not work with a submodule as `--repo`, with a
repository that borrows objects from another one (`git clone --shared` or `--reference`), or with links in `.git`.

### Why it does not use your git settings

Settings of a repository can make git start programs. So git never gets to see them: it works in a temporary directory with a copy of the branches and tags and a configuration of our own, and only reads the commits. Hooks, filters,
`GIT_*` variables and your global configuration are not used, and there is no network. The reasons are in ADR 43.

| Limit                        | Value             |
| ---------------------------- | ----------------- |
| Time for each call of git    | 60 seconds        |
| Size of one answer of git    | 128 MiB           |
| Files with branches and tags | 20,000, or 64 MiB |

`diff` reads all source files, which takes about 0.8 seconds for 189 files. It is only on the command line: neither the HTTP API nor MCP has it.

## 11. The HTTP server and the web UI

```sh
repo-intel index                       # the server needs an index
repo-intel serve --ui                  # http://127.0.0.1:4783, until Ctrl+C
```

Without `--ui`, there are only the API and MCP. All options are in the [reference of `serve`](#serve).

### HTTP routes

All are `GET` unless it says otherwise.

| Route                                                                                  | Parameters (`*` is required)                          | Answer                                                                               |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `/api/health`                                                                          | –                                                     | `{"ok":true,"version":"0.2.1"}`                                                      |
| `/api/status`                                                                          | –                                                     | As `status --json`                                                                   |
| `/api/search`                                                                          | `q`\*, `limit` (1–100), `path`, `lang`, `ftsOnly`     | As `search --json`                                                                   |
| `/api/symbols`                                                                         | `q`\*, `limit` (1–500)                                | As `symbol --json`                                                                   |
| `/api/graph`                                                                           | `includeTypeOnly` (default `true`)                    | `nodes` (`path`, `language`) and `edges` (`from`, `to`, `kinds`, `isTypeOnly`)       |
| `/api/cycles`                                                                          | `includeTypeOnly` (default **`false`**)               | As `cycles --json`                                                                   |
| `/api/deps`                                                                            | `path`\*, `includeTypeOnly` (default `true`)          | As `deps --json`                                                                     |
| `/api/dependents`                                                                      | `path`\*, `includeTypeOnly` (default `true`)          | As `dependents --json`                                                               |
| `/api/impact`                                                                          | `path`\*, `depth`, `includeTypeOnly` (default `true`) | As `impact --json`                                                                   |
| `/api/export`                                                                          | `path`\*, `name`\*                                    | As `export --json`                                                                   |
| `/api/cite`                                                                            | `value`\*                                             | As `cite --json`. Status 200 also if the citation is not valid                       |
| `POST /api/reindex`                                                                    | Body: `{"noVectors":true}`, `{}` or nothing           | As `index --json`, when it is done                                                   |
| `POST /mcp`                                                                            | MCP, Streamable HTTP                                  | See [the MCP server](#12-the-mcp-server-and-its-clients). `GET` and `DELETE` get 405 |
| `/`, `/icon.svg`, `/assets/index.css`, `/assets/index.js`, `/assets/elk-worker.min.js` | –                                                     | The page, only with `--ui`                                                           |

```sh
curl "http://127.0.0.1:4783/api/impact?path=src/utils/math.ts&depth=1"
curl -X POST -d '{"noVectors":true}' http://127.0.0.1:4783/api/reindex
```

```powershell
Invoke-RestMethod "http://127.0.0.1:4783/api/impact?path=src/utils/math.ts&depth=1"
Invoke-RestMethod -Method Post http://127.0.0.1:4783/api/reindex -Body '{"noVectors":true}'
```

The answer to the first one:

```json
[
  { "path": "src/features/esm-style.ts", "depth": 1 },
  { "path": "src/utils/index.ts", "depth": 1 }
]
```

- Flags are `true` or `false`, not `1` or `0`.
- Unknown parameters are refused, so that a typo does not go unnoticed.
- In `/api/graph`, `language` is `null` for files that are not indexed.
- **A reindex never downloads the model.** If it is missing, the answer has the reason in `embedError`.

### Errors

An error of the API is JSON with a code and a message:

```json
{ "error": { "code": "NOT_FOUND", "message": "Path does not exist: \"nope.ts\"" } }
```

| Status | Codes                                | Meaning                                                                              |
| ------ | ------------------------------------ | ------------------------------------------------------------------------------------ |
| 400    | `BAD_REQUEST`, `INVALID`             | A parameter or the body is wrong, or the path is not valid                           |
| 403    | `DENIED`, `OUTSIDE_ROOT`             | The path is [denied](#never-indexed-whatever-you-set) or leads out of the repository |
| 403    | `FORBIDDEN_HOST`, `FORBIDDEN_ORIGIN` | See [Protection](#protection)                                                        |
| 404    | `NOT_FOUND`, `NOT_INDEXED`           | The file is not there, or the index does not know it                                 |
| 404    | `UNKNOWN_ROUTE`                      | No such route, or the wrong method, such as `GET /api/reindex`                       |
| 409    | `REINDEX_RUNNING`                    | Another reindex, or another program, is updating the index                           |
| 413    | `TOO_LARGE`                          | The body is over 1 MiB                                                               |
| 500    | `INTERNAL`                           | An error in the program. The log on stderr says more                                 |
| 503    | `STOPPING`                           | The server was stopped during a reindex                                              |

Two cases have no such JSON: `GET` and `DELETE` of `/mcp` get 405 with an error of the MCP protocol, and requests that are no valid HTTP get 400 without a body.

### Protection

Any website that you open can send requests to `127.0.0.1` through your browser. So the server checks each request, for every route:

- It listens on `127.0.0.1` only. `--host` exists only to say that: `The server only listens on 127.0.0.1; there is no way to open it to others`.
- The `Host` header has to be `127.0.0.1`, `localhost` or `[::1]` with the right port. Otherwise the answer is `FORBIDDEN_HOST`. This stops pages that point a domain of their own to your machine (DNS rebinding).
- If there is an `Origin` header, it has to be the server itself or one of `--cors-origin`. Otherwise the answer is `FORBIDDEN_ORIGIN`. `--cors-origin` only takes pages on this machine.
- The answers are not cached (`Cache-Control: no-store`) and cannot be shown in a frame of another page. They also have `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- The Content-Security-Policy allows nothing (`default-src 'none'; frame-ancestors 'none'`), except for the page itself, which can load files of this server and nothing else:

  ```text
  default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  ```

**There is no login.** Every program and every user of this machine can read the index through the server, and use the language model if one is configured. On a machine that you share with others, do not
leave it running.

Because of the check of `Host`, the server cannot stand behind a proxy or a tunnel that passes on another name.

### The web UI

Open <http://127.0.0.1:4783> after `serve --ui`. The page loads nothing from other computers.

**The header** shows the counts of the index, how search works at the moment, and problems: files that were not parsed, and configurations that could not be loaded. **Reindex** updates the index; with **Skip embeddings**, only the scan
runs. Afterwards all views read their data again.

**Start here** comes before the graph if more than 100 files are indexed. With 100 or fewer, the graph is there at once. It has three lists, of 10 rows at most:

- **Files nothing imports (candidates):** good places to start reading, but only a guess. Files with `.test.`, `.spec.` or `.config.` in their name are left out, and so is all that is in a directory `test`, `tests`, `__tests__`, `e2e` or
  `scripts`. Other scripts and configurations can still be among them, and without type-only imports also files that are only imported as types.
- **Most used files:** those that the most other files import.
- **Largest folders:** by the number of indexed files, with a `/` at the end. A folder that holds at least 80 % of all files, such as `packages/` in a monorepo, makes way for the folders in it, if at least half of its files are in those.

A click on a file opens the graph with what is within 1 import of it. The first file that you open from another view does the same. A click on a folder puts it into **Path contains**, which looks for a part of the path: `src/` also finds
`examples/x/src/`, so the graph can have more files than the list says. **Show full graph** draws everything, and is disabled if that is [too much to draw](#limits-of-the-drawing). **Type-only imports** is here too, and changes the lists.
Once the graph is open, it stays open, also after a reindex. The button **Start here** goes back.

**Graph** shows files as boxes and imports as lines. Importing files are on the left.

- Red double borders mark files in a cycle, dashed lines imports that are type-only, and boxes with cut corners files that are not indexed.
- **Path contains** filters by a part of the path.
- **Type-only imports** decides whether they count, for the lines, the cycles and the inspector. The box is **off by default**, which holds for the page only: [commands, API and MCP](#type-only-imports) have defaults of their own.
- **Layers (ELK)** and **Force (cose)** are two ways to arrange the boxes.
- The list at the side has the import cycles and the files. It counts all files and shows the first 300. A click on a cycle marks its files.
- **… without imports** in this list counts the indexed files that import no other file of the graph and that none imports. Unless the box is ticked, it adds that type-only imports are not counted.
- If the index is empty, the list says `No files are indexed yet.`

**If the selected file is not in the graph,** the page says so. While the box is off, that can be the reason: a file that is not indexed, such as a declaration file or JSON, only appears with the imports that lead to it. The button
**Show type-only imports** ticks the box.

**The inspector** opens with a click on a file, in the graph or in the list:

- **The graph shows:** all files, or only those within 1, 2, 3 or 4 imports of this one. That is what it reaches by its imports, and what reaches it. The way never turns around, so two files that
  only share a helper do not appear because of each other.
- **A change can affect …:** the same as `impact`, with **Follow** as the depth. The colors in the graph show the distance. From 4 on they are the same.
- **Imported by** and **Imports:** as `dependents` and `deps`. While **Type-only imports** is off, these two and the one above are as with `--no-type-only`.
- **Trace an export:** as `export`.

Each path in the page is a button that shows the file in the graph. If the graph shows only what is around another file and this one is not in it, it takes that place. **Show all files** goes back.

**Search** has the filters of the command `search` and says how it searched. **Symbols** and **Citation** are the commands `symbol` and `cite`.

Before the first search, **Search** and **Symbols** say how to ask:

- **Search:** any of the words is enough, in names, paths and text, and the meaning counts if the index has embeddings. An identifier such as `getUserName` is also found by its parts, and from 3 letters on the beginning of a word is enough. Letter
  case, quotes and operators do not matter.
- **Symbols:** the name of one symbol, or how it starts. `getUser` finds `getUserName`, but `UserName` does not. Letter case does not matter for A to Z.

Below that are up to 3 examples to click on. They are made from names of files, and the page only offers those that have a result. It tries them when you open the view, and once more after a reindex. For **Search** it tries them by words only, so the model is
not loaded. A click on an example is an ordinary search with the settings of the form. That one can load the model, if **Words only** is off and the index has embeddings.

#### Limits of the drawing

| Size                               | What happens                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Up to 300 files with 750 imports   | Arranged neatly                                                                                           |
| Up to 2000 files with 4000 imports | Arranged quickly, which is less tidy                                                                      |
| More                               | Files that are not indexed are left out first. If it is still too much, nothing is drawn until you filter |
| Force layout                       | Up to 300 files. It stops after 8 seconds, however far it has come                                        |

The lists of the inspector end after 300 rows and say how many more there are.

### When the index changes outside

The server sees each update of `index` or `watch` at once, so each new request gets the new state. **A page that is open does not redraw by itself.** Load it again, or press Reindex, to see changes in the graph.

## 12. The MCP server and its clients

MCP (Model Context Protocol) is how assistants such as Claude Code use tools of other programs. `repo-intel` gives them six tools and two resources. All of them only read.

### Before you start

1. **Run `repo-intel index` in the repository.** The server never creates or changes the index, and does not start without one.
2. **Give `--repo` as an absolute path.** You cannot rely on the directory in which a client starts the server.
3. Keep the index up to date, for example with `repo-intel watch` in a terminal. The answers are as recent as the last update.

### Two ways to connect

|                       | `repo-intel mcp` (stdio)          | `repo-intel serve` (HTTP)                         |
| --------------------- | --------------------------------- | ------------------------------------------------- |
| Who starts it         | The client                        | You                                               |
| Address               | none                              | `http://127.0.0.1:4783/mcp`                       |
| Transport             | stdin and stdout                  | Streamable HTTP, without sessions                 |
| Good for              | One client. This is the usual way | Several clients at once, together with the web UI |
| Environment variables | Those that the client gives it    | Those of your terminal                            |

Both serve clients of the protocol version 2026-07-28 and older ones that begin with `initialize`. The tests use 2026-07-28, 2025-11-25 and 2025-06-18.

The examples below use `/home/me/shop` as the repository. Write paths of Windows in JSON with `/` or with `\\`.

### Windows

On Windows, npm installs `repo-intel` as a `.cmd` file, and not every client can start one. Claude Code 2.1.233 can: `"command": "repo-intel"` works there if `repo-intel` and Node.js 26.15.1 or newer are in
the `PATH` that it was started with. For other clients, or if that is not so, name Node.js and the program file instead:

```json
{
  "command": "node",
  "args": [
    "C:/tools/repo-intel/node_modules/@laden-st/repo-intel/lib/cli/src/index.js",
    "mcp",
    "--repo",
    "C:/work/shop"
  ]
}
```

This also avoids the [conflict with other packages](#another-package-with-the-same-command) of this name, and works on every system. From a checkout, the file is
`<checkout>/packages/cli/src/index.ts`. The `node` that the client finds has to be 26.15.1 or newer. If it is not, put the full path of the right one into `command`.

### Claude Code

> **How far this was tried:** with Claude Code 2.1.233 on Windows 10, in one run of `claude -p` over stdio with `"command": "repo-intel"`. It called the five tools that need no language model and read
> `repo-intel://status`, in 8.2 seconds and without a refused permission, and all answers were right. Over HTTP, only the connection was checked, with `claude mcp list`. **Not tried:** daily work in a session, whether
> Claude Code chooses the right tool by itself, and tool calls over HTTP.

For yourself, in the current project:

```sh
claude mcp add --transport stdio repo-intel -- repo-intel mcp --repo /home/me/shop
```

Everything after `--` is the command that Claude Code starts. If it does not find `repo-intel` or the right Node.js, or from a checkout, name the program file:

```sh
claude mcp add --transport stdio repo-intel -- node C:/tools/repo-intel/node_modules/@laden-st/repo-intel/lib/cli/src/index.js mcp --repo C:/work/shop
```

Where the entry is kept depends on `--scope`, or `-s`:

| Scope             | Who sees it                                         | File                    |
| ----------------- | --------------------------------------------------- | ----------------------- |
| `local` (default) | You, in this project                                | `~/.claude.json`        |
| `user`            | You, in all projects                                | `~/.claude.json`        |
| `project`         | Everyone who works on the project, if you commit it | `.mcp.json` at the root |

With `user`, one entry always serves the one repository that `--repo` names, whatever project you are in. So `local` or `project` usually fits better.

An `.mcp.json` for a project looks like this:

```json
{
  "mcpServers": {
    "repo-intel": {
      "type": "stdio",
      "command": "repo-intel",
      "args": ["mcp", "--repo", "/home/me/shop"]
    }
  }
}
```

An absolute path is hardly the same for everyone. If you share the file, each of you needs the same path, or you use a variable: Claude Code replaces `${SHOP_DIR}` in `args` with the environment variable.
Claude Code asks for your approval before it uses a server from `.mcp.json`; until then `claude mcp list` says `Pending approval`.

For a running `serve`:

```sh
claude mcp add --transport http repo-intel http://127.0.0.1:4783/mcp
```

```json
{
  "mcpServers": {
    "repo-intel": { "type": "http", "url": "http://127.0.0.1:4783/mcp" }
  }
}
```

Here `"type": "http"` is necessary. Without it, Claude Code takes the entry for a program to start.

To check it: `claude mcp list` and `claude mcp get repo-intel` in a terminal, and `/mcp` in a session. `claude mcp remove repo-intel` removes it. The
[documentation of Claude Code](https://code.claude.com/docs/en/mcp) has the details. It also describes a limit for the output of a tool, 25,000 tokens by default (`MAX_MCP_OUTPUT_TOKENS`), which the answer about a file with very many
dependents can reach.

### VS Code

> **Not tried.** This follows the [reference of VS Code](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) as of December 2026. The format has changed before, so look at the documentation of your version.

The current format has `mcpServers` at the top, like the examples above:

- for a workspace: `.mcp.json` at its root,
- for all your workspaces: `~/.copilot/mcp-config.json`.

```json
{
  "mcpServers": {
    "repo-intel": {
      "type": "stdio",
      "command": "repo-intel",
      "args": ["mcp", "--repo", "/home/me/shop"]
    }
  }
}
```

The older file `.vscode/mcp.json` has `servers` at the top instead of `mcpServers`. VS Code describes it as part of a deprecated mode, only for existing configurations.

### Claude Desktop and other clients

> **Not tried.**

Many clients read the same `mcpServers` object:

```json
{
  "mcpServers": {
    "repo-intel": {
      "command": "node",
      "args": [
        "/home/me/tools/node_modules/@laden-st/repo-intel/lib/cli/src/index.js",
        "mcp",
        "--repo",
        "/home/me/shop"
      ]
    }
  }
}
```

For Claude Desktop, the file is `claude_desktop_config.json`, in `%APPDATA%\Claude` on Windows and in `~/Library/Application Support/Claude` on macOS. Quit Claude Desktop completely and start it again after a change.

### Several repositories

One server serves one repository. For two, make two entries with different names, such as `repo-intel-shop` and `repo-intel-api`, each with its own `--repo`.

### Tools

A `*` marks a required input.

| Tool                 | Input                                                                                                                                                     | Answer                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `search_code`        | `query`\* (1–2000 characters); `limit` 1–100, default 10; `pathPrefix`; `language` (`typescript`, `tsx`, `javascript`, `jsx`); `ftsOnly`, default `false` | As `search --json`                                                       |
| `find_symbol`        | `query`\* (1–2000 characters); `limit` 1–500, default 50                                                                                                  | `{"symbols": […]}`                                                       |
| `trace_dependencies` | `path`\*; `direction`\*: `deps`, `dependents` or `impact`; `maxDepth` from 1, only for `impact`, default no limit; `includeTypeOnly`, default `true`      | `direction`, `path`, and `dependencies`, `dependents` or `impacted`      |
| `resolve_export`     | `path`\*; `exportName`\* (1–1000 characters)                                                                                                              | As `export --json`                                                       |
| `find_cycles`        | `includeTypeOnly`, default **`false`**                                                                                                                    | `{"cycles": [{"files": […]}]}`                                           |
| `explain_with_llm`   | `question`\* (1–2000 characters); `path`, a file or directory; `limit` 1–30, default 10; `ftsOnly`, default `false`                                       | See [the next chapter](#13-answers-of-a-language-model-explain_with_llm) |

- **The first five never use the network** and need no key. If the embedding model is missing, `search_code` searches by words and says why. `repo-intel index` downloads the model.
- **Errors** are results with `isError` and a message, so that the assistant can correct its call, for example `Path is never indexed or returned: ".env"` or `maxDepth is only possible with the direction "impact"`.
  `Internal error. The log of the server says more` means that the log on stderr has the cause.
- Paths can have up to 4096 characters. Unknown inputs are ignored, unlike in the HTTP API.
- There is no tool for a reindex, for `diff` or for `cite`.

### Resources

| Resource              | Contents                                                         |
| --------------------- | ---------------------------------------------------------------- |
| `repo-intel://status` | As `status --json`                                               |
| `repo-intel://graph`  | The whole graph as `/api/graph` gives it, with type-only imports |

A resource goes into the context of the assistant as a whole. If it has more than 1,000,000 characters, it is refused and not cut, since a part of a graph would give wrong answers. Use `trace_dependencies` then.

### What to tell your assistant

The results contain code and comments of the repository. The server tells the client to treat them as data and not as instructions. That is advice, not protection: be careful with an assistant that may run commands while it reads code that you do not
trust.

## 13. Answers of a language model: `explain_with_llm`

This tool is off until you turn it on. It lets a language model of your choice answer a question from the code that a search finds. An assistant that reads the code itself does not need it.

> **It sends code of your repository to the service that you configure.**
>
> **How far this was tried:** once with a real service, DeepSeek, with the address `https://api.deepseek.com` and the model `deepseek-flash`. The answer came after 2.0 seconds, with two verified citations and none rejected,
> and the key was neither in the answer nor in the log. Everything else was tried with a test service on `127.0.0.1`. **Not tried:** other services, errors of a real one, long answers, and a call from Claude Code.

### Turning it on

All three variables are necessary, and none has a default:

| Variable                  | Meaning                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------- |
| `REPO_INTEL_LLM_API_KEY`  | The key for the service. If a service on your machine needs none, put any text here           |
| `REPO_INTEL_LLM_BASE_URL` | The address of a service that is compatible with OpenAI, such as `https://api.example.com/v1` |
| `REPO_INTEL_LLM_MODEL`    | The name of the model, as the service calls it                                                |

They have to be set for the process of `mcp` or `serve`. For `mcp`, that is usually the `env` block in the configuration of the client:

```json
{
  "mcpServers": {
    "repo-intel": {
      "type": "stdio",
      "command": "repo-intel",
      "args": ["mcp", "--repo", "/home/me/shop"],
      "env": {
        "REPO_INTEL_LLM_API_KEY": "<your key>",
        "REPO_INTEL_LLM_BASE_URL": "https://api.example.com/v1",
        "REPO_INTEL_LLM_MODEL": "<name of the model>"
      }
    }
  }
}
```

**Never commit a file with a key in it.** Claude Code can take the value from your environment, with `"${REPO_INTEL_LLM_API_KEY}"` in the file. In `claude mcp add`, each variable is an `--env`. Put another option between the last one and the
name, or the name is taken for a variable too:

```sh
claude mcp add --env REPO_INTEL_LLM_MODEL=<model> --transport stdio repo-intel -- repo-intel mcp --repo /home/me/shop
```

For `serve`, set the variables in the terminal before you start it.

The address must not have a user, a password, a query (`?…`) or a fragment (`#…`).

> **`http://` sends everything unencrypted:** your key and up to 40,000 characters of code. It is accepted because services on your own machine use it. For anything else, use `https://`.

`--offline` turns the tool off, even if all three are set.

### What is sent

`POST <base>/chat/completions` with `Authorization: Bearer <key>` and a body with `model`, `messages` and `"stream": false`. The messages have:

- the question,
- up to 30 pieces of code from the index (`limit`, default 10), 40,000 characters at most. Files that are [never indexed](#never-indexed-whatever-you-set) cannot be among them,
- instructions for the model.

There is one request for each call, without a retry. It is given up after 60 seconds or if the answer is over 256 KiB. Redirects are refused, because they would send the code somewhere else.

### What comes back

| Field               | Contents                                                                       |
| ------------------- | ------------------------------------------------------------------------------ |
| `available`         | `true`, or `false` with a `reason`                                             |
| `model`             | The name of the model                                                          |
| `answer`            | The text of the model. **Nothing in it is checked**                            |
| `verifiedCitations` | Places that the model has cited and that exist in the index                    |
| `rejectedCitations` | Places that it has cited and that do not exist or are not allowed, with a code |
| `sources`           | The pieces of code that were sent                                              |

**A verified citation says that these lines exist.** It does not say that they support the answer. Read them.

### Code that talks to the model

Comments in a repository can contain instructions for a language model. Each piece of code is therefore sent between tags with a random name, `<untrusted_code_NONCE>`, that is new for each request, and the model is told to
follow nothing in between. What looks like such a tag in the code is made harmless. **That lowers the risk, but does not remove it.** Do not trust an answer about code that you do not trust.

### Reasons and errors

With `"available": false`:

| `reason`                                                                         | Meaning                              |
| -------------------------------------------------------------------------------- | ------------------------------------ |
| `LLM API key is not configured (set …)`                                          | The key is missing                   |
| `LLM service is not configured (set REPO_INTEL_LLM_BASE_URL)`                    | The address is missing               |
| `LLM model is not configured (set REPO_INTEL_LLM_MODEL)`                         | The model is missing                 |
| `REPO_INTEL_LLM_BASE_URL must be an http(s) URL without user, password or query` | The address cannot be used           |
| `The server was started with --offline`                                          | Start it without                     |
| `No code in the index matches the question`                                      | Nothing was sent. Ask in other words |

Errors, with `isError`:

| Message                                             | Meaning                                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `The LLM service answered with HTTP 401`            | Usually a wrong key. Other numbers are possible, such as 404 for a wrong address or model |
| `The LLM service did not answer within 60 s`        | Too slow. A smaller `limit` sends less code                                               |
| `The LLM service could not be reached (<code>)`     | Wrong address, no network, or a redirect                                                  |
| `The LLM service sent more than 262144 bytes`       | The answer is over 256 KiB                                                                |
| `The LLM service returned no valid chat completion` | The service is not compatible, or the address lacks a part such as `/v1`                  |
| `The request was cancelled`                         | The client has given up                                                                   |

The key is never in an answer or in the log.

## 14. Network, privacy and security

### What uses the network

| What                                      | When                                                                                                      | How to prevent it                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Download of the model from huggingface.co | The first `index` or `watch` with embeddings; `search`, if the index has embeddings and the model is gone | `--offline`, `--no-vectors`, for `search` also `--fts-only` |
| The language model that you configure     | Only when `explain_with_llm` is called, and only if all three variables are set                           | Do not set them, or use `--offline`                         |

Nothing else does. There is no telemetry and no check for updates. The server on `127.0.0.1` cannot be reached from other machines, and the page loads nothing from them. Installing the package uses the npm registry, of course.

### What leaves your machine

- With the download of the model: a request for its files, and your `HF_TOKEN` [if you have set one](#your-hugging-face-token). Nothing about your code.
- With `explain_with_llm`: the question and [pieces of your code](#what-is-sent).
- **What an MCP client does with the results is up to the client.** An assistant usually sends them to its language model. So with an MCP client, code of your repository can leave your machine, even though `repo-intel` itself sends nothing.

### Environment variables

| Variable                                                                    | Read by                          | Meaning                                                |
| --------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------ |
| `REPO_INTEL_LLM_API_KEY`, `REPO_INTEL_LLM_BASE_URL`, `REPO_INTEL_LLM_MODEL` | `mcp`, `serve`                   | See [Turning it on](#turning-it-on)                    |
| `HF_TOKEN`, else `HF_ACCESS_TOKEN`                                          | The library, for the download    | Sent to huggingface.co. Not needed                     |
| `PATH`                                                                      | `diff`                           | Where to find git                                      |
| `REPO_INTEL_REAL_EMBEDDINGS`, `REPO_INTEL_MODEL_CACHE`                      | Only the tests of this project   | Run the test with the real model, and where to keep it |
| `VITE_API_TARGET`                                                           | Only the development of the page | Where the development server finds the API             |

No variable changes the place of the index or of the model. Use `--db` and `--cache-dir`.

### A repository that you do not trust

Reading the code of others is what this program is made for, and it treats that code as hostile. It never runs it. Still, know what is covered and what is not:

| Danger                                                          | What is done, and what is left to you                                                                                       |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Links and `tsconfig.json` files that lead out of the repository | Refused before anything touches their target. A few cases remain open: ADR 6 and 11                                         |
| Git settings and hooks that start programs                      | `diff` does not use them. Other tools, such as your editor or `git status`, do: this program does not protect you from that |
| An index that comes with the repository                         | **Up to you:** delete `.repo-intel` and run `index` yourself                                                                |
| Files that crash the parser or keep it busy                     | They end only the child process, and are left out                                                                           |
| A `repo-intel.json` with bad intentions                         | It can only leave out files. Look at it if you wonder why something is missing                                              |
| Comments with instructions for a language model                 | **Partly up to you:** the results are marked as data, but no mark is safe                                                   |
| Invisible characters that make code look like something else    | Shown as `\u202e` and the like, on the command line and in the page                                                         |

A link that somebody exchanges at the very moment between the check and the use is not detected. That takes a program that can write to the repository while `repo-intel` runs.

### Secrets

Files such as `.env` and private keys [never get into the index](#never-indexed-whatever-you-set). That goes by names, and for private keys also by content. **A password or token that is written in the middle of a source file is not
recognized.** It gets into the index like any other code, and from there into search results.

### Reporting a vulnerability

Please [report it privately](https://github.com/laden-st/repo-intel/security/advisories/new) and not in a public issue.

## 15. Troubleshooting

Start with these two:

```sh
repo-intel --version       # must say: repo-intel 0.2.1
repo-intel status          # what the index has, and what is broken
```

### Installation

| Message or symptom                                                                | Cause                                                                                          | What to do                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: onnxruntime-node…, protobufjs…` | pnpm reports scripts that it has not run                                                       | Install again with `--ignore-scripts`                                                     |
| `repo-intel` does something else, or knows other commands                         | [Another package](#another-package-with-the-same-command) has installed a command of this name | `npx repo-intel` or `pnpm exec repo-intel` in a project, or `node …/lib/cli/src/index.js` |
| Windows: `npx repo-intel` says `Cannot find module …\lib\cli\src\index.js`        | The package was installed with pnpm                                                            | `pnpm exec repo-intel`                                                                    |
| `The web UI is not complete. "pnpm build" makes it: …`                            | `serve --ui` from a checkout without a built page                                              | `pnpm build`                                                                              |
| Syntax errors or missing functions at the start                                   | Node.js is too old                                                                             | `node -v` has to print v26.15.1 or newer                                                  |

### The index

| Message or symptom                                                                | Cause                                                                                 | What to do                                                                                                         |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `There is no index at … Run "repo-intel index" first`                             | No index yet, a wrong `--repo`, or a forgotten `--db`                                 | `repo-intel index`, with the same `--repo` and `--db`. Note that `--repo` is not searched in the directories above |
| `The index is being updated by another program. Try again when that has finished` | A `watch`, an `index` or a reindex is running                                         | Wait. If `watch` runs, you do not need `index`                                                                     |
| `The index has schema version X, but 3 is needed: index the repository again`     | It was made by another version                                                        | `repo-intel index`. If that says that the index is newer, see the next line                                        |
| `Index schema version X is newer than the supported version 3`                    | It was made by a newer version                                                        | Update `repo-intel`, or delete `.repo-intel` and run `index`                                                       |
| `… is a link. Remove it, or choose another place with --db`                       | `.repo-intel` or a file in it is a link                                               | Remove the link. For an index in another place, use `--db`                                                         |
| `… is not from this program. Delete …`                                            | A file next to the index that `repo-intel` cannot have made                           | Do what the message says, and find out where it came from                                                          |
| `repo-intel.json …`                                                               | A mistake in that file                                                                | See [the list of messages](#repo-inteljson)                                                                        |
| `Not parsed: <path>: …`                                                           | A syntax error in this file                                                           | Repair it. Until then, it has no symbols and imports in the index                                                  |
| `Parser crashed (native stack overflow or fatal error)`                           | The file is nested too deeply                                                         | Nothing, or leave it out with `repo-intel.json`                                                                    |
| `Indexing timed out (no result within the time limit)`                            | The file took more than 60 seconds                                                    | The same                                                                                                           |
| `The parser crashed on 50 files. They are marked and will be left out: …`         | Too many crashes in one run. For timeouts, the limit is 5                             | Run `index` again; it goes on after them                                                                           |
| `The scan timed out while no file was being indexed (no progress for 60 s)`       | A very slow disk, or patterns in `.gitignore` or `repo-intel.json` that take for ever | Run it again. If it stays, look at those patterns                                                                  |
| `Warning: …tsconfig.json: Could not be loaded; its path aliases are not applied`  | It is broken, or `extends` leads out of the repository or back to itself              | Repair it, or index the directory that contains everything                                                         |
| Windows: `.repo-intel` cannot be deleted                                          | `serve` or `mcp` has it open                                                          | Stop them. An MCP client that is running has started one                                                           |

### Missing or wrong answers

| Message or symptom                                                | Cause                                                                | What to do                                                   |
| ----------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------ |
| `Path is never indexed or returned: ".env.example"` (`DENIED`)    | The name is on the [deny list](#never-indexed-whatever-you-set)      | Nothing. This cannot be changed                              |
| `Path is outside the repository: …` (`OUTSIDE_ROOT`)              | The path or a link in it leads out                                   | Use a path relative to the repository, or the right `--repo` |
| `Path is not in the index: …` (`NOT_INDEXED`)                     | The file is new, left out, or of a type that is not indexed          | `repo-intel index`, then look at `skipped` in `index --json` |
| A file is missing                                                 | `.gitignore`, `repo-intel.json`, over 2 MiB, minified, a link        | `repo-intel index --json` lists it with the reason           |
| An alias is `external` or `unresolved`                            | The closest `tsconfig.json` does not have it, or could not be loaded | `repo-intel status`. See [Path aliases](#path-aliases)       |
| A package of the monorepo is `external`                           | Not in the list of packages, or its entry is not in `dist`           | See [Monorepos](#monorepos)                                  |
| `export` says `Not found` for a CommonJS file                     | The export is not assigned at the top level                          | See [CommonJS](#commonjs)                                    |
| `Searched by words only: …`                                       | No embeddings or no model                                            | See [the reasons](#when-search-works-by-words-only)          |
| Search finds only unrelated code, all with `[vector]`             | Nothing fits, and the closest is shown all the same                  | Use other words, or `--fts-only`                             |
| `not valid: Expected path:line or path:line-end (INVALID_FORMAT)` | The citation has another form                                        | For example `src/a.ts:10-20`                                 |
| `not valid: Line 900 is after the last line, 6 (OUT_OF_RANGE)`    | The file is shorter, or the index is old                             | `repo-intel index`, then check again                         |

### The model

| Message or symptom                                                                                       | Cause                                              | What to do                                                                                           |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Xenova/all-MiniLM-L6-v2 is not in <dir>. Run "repo-intel index" once without --offline to download it.` | `--offline`, and the model is not there            | Run it once with network, or [bring the model over](#a-machine-without-network)                      |
| `The embedding model could not be loaded. "repo-intel index" downloads it`                               | `serve` and `mcp` never download it                | `repo-intel index`, with the same `--cache-dir`                                                      |
| `Not all chunks have been embedded: …`                                                                   | The model is missing, or embedding was interrupted | `repo-intel index` again                                                                             |
| Embedding takes very long                                                                                | About 75 ms for each piece on a laptop             | Let it run once, later only changes are embedded. Or leave out generated code, or use `--no-vectors` |

### `watch`

| Message or symptom                                                 | Cause                                         | What to do                                           |
| ------------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------- |
| An error with `ENOSPC` on Linux                                    | Too few inotify watches. The disk is not full | [Raise the limit](#differences-between-systems)      |
| WSL2: changes are not noticed                                      | The repository is below `/mnt`                | Keep it in the file system of Linux, or run `index`  |
| `The index was not updated: …`                                     | This update failed                            | Remove the cause. The next change starts another one |
| `Going on without embedding anything, until this is started again` | The model could not be loaded                 | Run `index` once, then start `watch` again           |

### `diff`

| Message or symptom                                                                                         | Cause                                                                             | What to do                                                                                           |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `git was not found in PATH`                                                                                | git is not installed, or only found through a relative entry or in the repository | Install git, or repair `PATH`                                                                        |
| `… is not the top directory of a git working tree`                                                         | `--repo` is a directory below it, or there is no git                              | Use the root of the repository, and index that                                                       |
| `There is no commit "main"`                                                                                | No branch, tag or commit of this name here                                        | `git branch --all`. In a fresh clone, it may be `origin/main`                                        |
| `Not the name of a commit: "a..b"`                                                                         | Ranges are not possible                                                           | Use one name. The comparison is always with the files on the disk                                    |
| `There is no commit yet to compare with`                                                                   | A new repository                                                                  | Commit something first                                                                               |
| `main cannot be compared with HEAD: they have no commit in common, or the clone is too shallow to know it` | A shallow clone, as in many CI systems                                            | Get more history: `git fetch --unshallow`                                                            |
| `This git repository borrows objects from another one, which is not supported`                             | Cloned with `--shared` or `--reference`                                           | `git repack -a`, then delete `.git/objects/info/alternates`. Or clone it again without these options |
| A new file is not listed                                                                                   | It is not in the index yet                                                        | `repo-intel index`                                                                                   |

### `serve` and the page

| Message or symptom                                         | Cause                                             | What to do                                                         |
| ---------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------ |
| `listen EADDRINUSE: address already in use 127.0.0.1:4783` | Another `serve`, or another program, has the port | `--port 4784`, or `--port 0` for any free one                      |
| `FORBIDDEN_HOST`                                           | Another name, another port, or a proxy in between | Use `http://127.0.0.1:<port>` or `http://localhost:<port>`         |
| `FORBIDDEN_ORIGIN`                                         | A web page of another address asks                | If it is yours and on this machine: `--cors-origin <its address>`  |
| `REINDEX_RUNNING` (409)                                    | Another update is running                         | Wait, then try again                                               |
| `BAD_REQUEST` with `Unrecognized key: "x"`                 | An unknown parameter                              | See [the routes](#http-routes)                                     |
| `UNKNOWN_ROUTE` for `/`                                    | The server runs without the page                  | Start it with `--ui`                                               |
| The graph is not drawn, or **Show full graph** is disabled | More than 2000 files or 4000 imports              | Filter by a directory, or choose a file and show what is around it |
| The graph shows an old state                               | An open page does not redraw by itself            | Load the page again                                                |

### MCP

| Message or symptom                                                                                | Cause                                                   | What to do                                                                                |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| The client cannot start or connect the server                                                     | No index, a relative `--repo`, or a wrong path          | Run the same command in a terminal. It must say `repo-intel serves … over stdio` and wait |
| Windows: the client does not find or start `repo-intel`                                           | It is a `.cmd` file                                     | [Use `node` as the command](#windows)                                                     |
| The client starts it with an old Node.js                                                          | It has another `PATH` than your terminal                | The full path of the right `node` as `command`                                            |
| Claude Code: `Pending approval`                                                                   | Servers in `.mcp.json` have to be approved              | Start `claude` in the project and approve it                                              |
| `This resource has … characters, more than the 1000000 that are allowed`                          | The graph is too large for one answer                   | Use `trace_dependencies`                                                                  |
| Answers are out of date                                                                           | The server never updates the index                      | `repo-intel index`, or keep `watch` running                                               |
| `explain_with_llm`: `LLM API key is not configured (set …)`                                       | The variables are not set for the process of the server | Put all three into the `env` block of the client. See [Turning it on](#turning-it-on)     |
| `explain_with_llm`: `The LLM service answered with HTTP 401`                                      | Usually a wrong key                                     | See [Reasons and errors](#reasons-and-errors) for this and other numbers                  |
| `explain_with_llm`: `The LLM service did not answer within 60 s`, `… sent more than 262144 bytes` | The service is too slow, or answers too much            | A smaller `limit`, or another model                                                       |

If none of this helps, open an [issue](https://github.com/laden-st/repo-intel/issues) with the command, its output, and the versions of `repo-intel`, Node.js and your system. Look through the output first: it can have paths and code in it.

## 16. Updating, rebuilding and removing

### Updating `repo-intel`

1. Stop `watch` and `serve`, and quit MCP clients that have started `repo-intel mcp`.
2. Install the new version, in the way that you have chosen before: `npm install --global --ignore-scripts @laden-st/repo-intel@latest`, in a project the same without `--global`, or
   `pnpm add --ignore-scripts @laden-st/repo-intel@latest`. If you have built the package yourself, [build and install it again](#build-the-package-from-source) from a newer checkout.
3. Run `repo-intel index` in each repository. It migrates the index if necessary, and parses every file once if the version of the indexer has changed. Embeddings of code that comes out the same are kept.
4. Start the others again.

### Making the index again

```sh
rm -r .repo-intel                                   # Linux, macOS
repo-intel index
```

```powershell
Remove-Item -Recurse -Force .repo-intel             # Windows. Stop serve, mcp and watch first
repo-intel index
```

This is safe: the index has nothing that does not come from the files. Everything has to be embedded again.

### Removing everything

1. Stop `watch`, `serve` and the MCP clients.
2. Take the entry out of your MCP clients. For Claude Code: `claude mcp remove repo-intel`.
3. Delete `.repo-intel` in each repository, or the file that you gave with `--db`, with those that start with the same name.
4. Delete the model: `~/.cache/repo-intel/models`, or your `--cache-dir`.
5. Remove the package, with `npm uninstall @laden-st/repo-intel`, `npm uninstall --global @laden-st/repo-intel`, or `pnpm remove @laden-st/repo-intel`.
6. If you like, delete `repo-intel.json` from your repositories. Only this program reads it.

### Left over temporary directories

They stay only after a second Ctrl+C, or if a program was killed. First make sure that no `index`, `watch`, `serve` or `diff` is running. Then list them, look at the list, and delete them:

```sh
ls -d "${TMPDIR:-/tmp}"/repo-intel-git-* "${TMPDIR:-/tmp}"/repo-intel-scan-*
rm -r "${TMPDIR:-/tmp}"/repo-intel-git-* "${TMPDIR:-/tmp}"/repo-intel-scan-*
```

```powershell
Get-ChildItem $env:TEMP -Directory | Where-Object Name -Match '^repo-intel-(git|scan)-'
Get-ChildItem $env:TEMP -Directory | Where-Object Name -Match '^repo-intel-(git|scan)-' | Remove-Item -Recurse
```

`repo-intel-git-*` has names of branches and tags in it. `repo-intel-scan-*` has notes on which file was being parsed; an `index` a week or more later deletes those by itself.
