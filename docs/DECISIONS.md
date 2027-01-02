# Decisions

## 1. Node runs the TypeScript sources directly

- **Decision:** no build step for work in this repository, except for the web UI (see 32). Packages export `./src/index.ts`, imports carry the `.ts` extension, and
  `tsc` 7 only type-checks. `erasableSyntaxOnly` keeps out syntax that Node cannot strip.
- **Why:** nothing to rebuild between an edit and a test run, and stack traces point at the sources.
- **Rejected alternative:** compiling to `dist` with project references.
- **Trade-off:** Node does not strip types inside `node_modules`, so what is published has to be built (see 38), and code
  that names another file by its extension has to work with both. No enums, no parameter properties.

## 2. `Database` is imported from `node:sqlite` in one file, as `DatabaseSync`

- **Decision:** `packages/core/src/db/sqlite.ts` re-exports `DatabaseSync` under the name `Database`;
  everything else imports it from there.
- **Why:** on Node 26.15 both names are the same class, but `@types/node` 26.6 only declares
  `DatabaseSync`.
- **Rejected alternative:** augmenting the `node:sqlite` module types ourselves.
- **Trade-off:** one extra file, to be deleted once the typings declare `Database`.

## 3. Schema grows by migrations, one slice at a time

- **Decision:** `PRAGMA user_version` counts the migrations applied. Version 1 creates `files`, version 2
  `symbols`, `imports`, `exports` and `index_state`, version 3 `chunks` and `chunks_fts`. An index with a
  higher or a negative version is refused.
- **Why:** a table designed before the code that uses it is a guess.
- **Rejected alternative:** the full schema up front.
- **Trade-off:** each following slice adds a migration.

## 4. Change detection: stat data, then content hash, then parse

- **Decision:** a file is skipped without being opened when size, mtime and ctime match, both times are at
  least 2 s older than the last read, and that read is not in the future. Otherwise its SHA-256 decides. Rows also store the indexer
  version, and a different version means a new parse.
- **Why:** a repeated scan must parse nothing, including after a `git checkout` that only moves mtimes.
  The ctime catches edits that keep the size and restore the mtime; the 2 s margin catches edits within
  the timestamp resolution of the file system. A read in the future means that the clock was set back, which
  makes the margin meaningless.
- **Rejected alternatives:** mtime only (misses edits, parses again after a checkout); always hashing
  (reads the whole repository on every scan).
- **Trade-off:** a scan right after an edit, a clone or a checkout hashes the fresh files once more. A rename is a removal plus
  an addition, so the file is parsed again.

## 5. The scan is synchronous, atomic per file, committed in batches, with an injected indexer

- **Decision:** `scanRepo()` takes a `FileIndexer` and calls it in the `SAVEPOINT` that updates the file's
  row. Savepoints are grouped into transactions of about 250 ms. Syntax errors are returned and stored, and
  so is a stack overflow while a deeply nested file is parsed; other exceptions abort the scan. Stat data, removals and `indexer.finish()` share one last transaction.
- **Why:** `node:sqlite` and `oxc-parser`'s `parseSync` are synchronous. A file's row and the data
  derived from it change together, so an interrupted scan resumes where it stopped. The scanner does not
  depend on the parser. Every commit rewrites the index pages it touched: with one per file, commits took
  two thirds of a first scan. `temp_store = MEMORY` keeps the savepoint journal off the disk.
- **Rejected alternatives:** one transaction per file (slow); one for the whole scan (an interruption loses
  everything, and other processes cannot write); batches of a fixed number of files (the lock could be held
  for long); treating an indexer exception as a syntax error (hides bugs).
- **Trade-off:** a killed process loses up to 250 ms of work. A scan blocks the event loop. A deeply nested
  file overflows the native stack of `oxc-parser` and ends the process with `0xC00000FD`
  (`STATUS_STACK_OVERFLOW`), which JavaScript cannot catch. 5,125 nested empty blocks are enough, 10,250 bytes;
  for nested functions, about 1,800. The CLI and the server therefore have to run scans in a process of their
  own (`node:child_process`, see 23). `worker_threads` do not help: the overflow of a thread ends the whole process.

## 6. Path inputs are checked before and after `realpath`; the scan follows no links

- **Decision:** `resolveInRepo()` checks confinement and denied names on the path as written, then again
  on its real path. In between, `followLinks()` goes through the path name by name: it reads a link with `readlink` and
  checks the target before anything touches it. `realpath` only gets a path without links. On Windows any colon that
  does not follow a leading drive letter is rejected too. The scan skips every symlink and junction.
- **Why:** the first check keeps the process from probing paths outside the root or opening UNC
  connections. `realpath` on a link would do the same for its target: a link to `//server/share` in a repository would
  send the credentials of the user there. The second check catches Windows aliases: `.env::$DATA` opens `.env`. A link
  target inside the repository is indexed under its own path anyway.
- **What counts as outside:** a target that is not written with the path of the root or with the alias it was opened by;
  one with `..` after a name, since `a/../b` depends on whether `a` is a link; on Windows, a relative link that is
  reached through an absolute one. There `..` starts from the place of a junction, and not from where that leads (tried:
  Node.js reads a file next to the repository, while the link itself names one inside). More than 40 links are an
  error, and so is a loop.
- **Rejected alternatives:** a single check on the real path; `realpath` first and the check after it, which is too late.
- **Trade-off:** source reachable only through a link is not indexed. A link inside of the repository that is written in a
  third way (another junction, a drive made with `subst`) is refused, because only a look at it could tell where it
  leads. A path costs one `lstat` for each name in it. Something swapped in between the check and the use is not
  detected: a link in place of a file or directory that was checked. That takes an attacker who can write to the
  repository while the program runs.

## 7. Denied names cannot be overridden; `.gitignore` is respected on top

- **Decision:** the deny list in `policy.ts` applies to the scan and to path inputs. `.gitignore` files
  inside the root are applied through the `ignore` package, with the deepest file taking precedence and
  letter case ignored except on Linux. A directory whose `.gitignore` cannot be read or is over 1 MiB is
  skipped as a whole, and a scan fails if that is the root. On Windows, trailing dots and spaces are dropped
  before a name is checked, because Windows drops them too: `dist.` opens `dist`.
  A repository can leave out more with `repo-intel.json` (see 42), and nothing can leave out less.
- **Why:** a secret must stay out even when it is committed. Build output that `.gitignore` names is
  noise.
- **Rejected alternative:** the deny list alone, which would index `coverage/` or generated clients.
- **Trade-off:** `.repo-intel` is denied because it is the default place of the index. `.env.example` and a file named `.environment.ts` are denied too. `.git/info/exclude`,
  the global gitignore and `.gitignore` files above the root are not read.

## 8. Vectors are bound through their own view of the buffer

- **Decision:** `toVectorBlob()` returns `new Uint8Array(v.buffer, v.byteOffset, v.byteLength)`.
- **Why:** `new Uint8Array(v.buffer)` covers the whole buffer. Embeddings of a batch are slices of one
  tensor, so it would store the entire batch for every row.
- **Rejected alternative:** copying each vector first.
- **Trade-off:** none; for a vector that owns its buffer the result is the same.

## 9. Declaration files are not indexed

- **Decision:** `detectLanguage()` returns nothing for `*.d.ts`, `*.d.mts` and `*.d.cts`, so they count as
  unsupported. An import that leads to one is still `resolved`.
- **Why:** most are generated or describe code that lives elsewhere. They would duplicate symbols and
  compete with the real declaration in every search.
- **Rejected alternative:** indexing them with a flag that every query has to filter on.
- **Trade-off:** hand-written ambient types cannot be searched, and an export chain that ends in a
  declaration file has no symbol.

## 10. Schema v2: symbols, imports and exports as written, plus the import target

- **Decision:** rows hold what the source says. The only derived data are `imports.resolution` and
  `imports.resolved_path`, tied together by a `CHECK`. `resolved_path` is not a foreign key.
  `imports.is_computed` marks a specifier that is an expression, so that `import(name)` is never looked up
  as a package called `name`. An imported name that is exported again (`import { a } from "./a"; export { a }`)
  is stored like `export { a } from "./a"`, as the ECMAScript specification treats it.
- **Why:** imports can be resolved again without the source. A target may be a file that is not indexed, such
  as JSON, or one that is indexed later in the same scan.
- **Rejected alternative:** storing file ids as targets, which would need a second pass and lose the rest.
- **Trade-off:** `symbols.kind` has no value for a namespace: only its members are listed, under its name.
  What a CommonJS file exports is stored in the same columns (see 40).
  After a syntax error the rows are what the parser could save: all of them if it recovers, as from a required
  parameter after an optional one, and none if it returns no tree, as for a missing brace. Either way the error is
  stored with the file.

## 11. `oxc-resolver` finds, `resolveInRepo()` decides

- **Decision:** every path the resolver returns goes through `resolveInRepo()`. A path outside the root or
  denied by name is never stored. An import without a target is `unresolved` if its specifier is a path, a
  `#name` or matches `paths` in `tsconfig.json`. Otherwise it is `external`, unless it names a package of the
  repository itself (see 35). The closest `tsconfig.json` or `jsconfig.json` is searched by our own code, up to the root, and
  passed explicitly. The search ends at a file that is broken or a link to the outside: its directory has no aliases.
- **`jsconfig.json`** goes through the same code as `tsconfig.json`, so all that is said here of one holds for both, and the tests
  run the hostile cases of `tsconfig.json` under both names. In a directory with both, `tsconfig.json` counts, even if it is broken, as in editors
  and TypeScript. The resolver itself sets `allowJs` for this name, and never looks for a `jsconfig.json` that it was not
  told of: not next to a file, nor in a directory or a package that `extends` or `references` name (tried with the pipe, and held by a test).
- **A directory with one of these names** is no configuration, as for TypeScript, and the search goes on. The resolver would go on to the
  `tsconfig.json` in it, which nobody had checked: until M4a, `tsconfig.json/tsconfig.json` with `extends` led to a network path.
- **A backslash in a name** is a separator on Windows only. A target with one is `unresolved` elsewhere, because a stored path cannot
  have it, and `resolveInRepo()` would take `a\b.ts` for `a/b.ts`.
- **The resolver is given less to decide.** It gets `modules: []`, so it does not search `node_modules`. Our own code finds
  the package there, up to the root. A copy is `external` at once, and nothing in it is opened. Only if the package is a
  link to a directory of this repository does the resolver look for it, and then only in the one `node_modules` where
  the link is. A `#name` that stands for a package is handled in the same way.
- **What could lead outside is checked before the resolver runs**, since it opens a path before it can be rejected:
  - Links: `ast/lookups.ts` decides whether the resolver may look for a path. The resolver also opens the same name with other
    extensions and suffixes, `index.*`, `package.*` and `tsconfig.*` of a directory, and the closest `package.json` along
    the path as it is written. So the directory is listed once per scan, and a request is refused if a link that leads
    outside has the same name, or this name and an extension, without regard to case. In doubt it is refused: for `~`,
    since `LINKED~1` can be the short name of a link, for `:`, and beyond ASCII. The resolver may take what follows `?` or
    `#` for a suffix, so what is in front of them is checked as well. The same check applies to every target below.
  - Specifiers: a path that leaves the root is `unresolved`. For `package/../x` only aliases are tried. `?query` is cut off,
    and a path is checked with `#fragment` and without. On Windows, a drive in the middle (`x/C:/y`) is refused; on other
    systems `C:/x` and `\x` are, which the resolver would look for in `node_modules`. On Windows `/x` is refused too: the
    resolver looks for it on the drive of the current directory. NUL is refused everywhere, because the resolver reads
    `\0#` as `#`, and so is half of a surrogate pair, which becomes U+FFFD on the way to it.
  - `main`: the resolver gets `mainFields: []` and leads to the `package.json` of a directory instead. `main` is applied
    by our own code if it stays in the root; otherwise `index` counts. The resolver gets it as a path from the importing
    file, whose options have been checked: with `references`, another file can have others. If a path is the root itself,
    it gets a slash at the end; for `..` the resolver would also look for `<root>.ts`, next to the root.
  - `imports` and `exports`: `#name` is only looked up if the closest `package.json` is not above the root and has no equal
    keys in what the resolver reads, and if nothing that `imports` has for this name, under any condition, holds `..`, a drive, or a slash or
    backslash at the start. This is checked with the text for `*` filled in, since `..*..` becomes `../..` with a slash.
    The same goes for `exports` of a linked package, and of the package that the file is in, if the import starts with its
    name. The name is cut as the resolver does it: `a/b`, `@/x` and `@s/` are names for it. A URL or the name of another
    package in `exports` is left out, since the resolver refuses it.
  - `extends` and `references`: our own code reads every file they lead to, also in `node_modules`. If one is outside, over
    1 MiB or not valid, the `tsconfig.json` counts as broken and is reported. So does one that extends a `#name`,
    and on Windows one that names a file with a dot or space at the end or with the name of a device, also in a package
    (`pkg/CON.json`). For `b.json.` the resolver opens `b.json`, while for Node.js there is no such file; with `CON.json` it
    waits for input for ever. While it loads a `tsconfig.json`, the resolver cannot be kept from searching `node_modules`. So
    for a package in `extends`, every `node_modules` up to the root is checked, with `exports` of the package, and `tsconfig` and
    `main` of every directory that this leads to. A `?` or `#` in the name of the package is refused.
  - `paths`, `baseUrl`, `rootDirs`, `moduleSuffixes`: taken from `findTsconfigSync()`. A relative import
    from one of `rootDirs` is checked in all of them; other imports have nothing to do with them. A suffix has to start with
    a dot. A key `__proto__` in `paths` is invisible to our code, so `paths` with one are not used. An import that one of these options would send outside is resolved without the `tsconfig.json`. Of `paths`, only the entry counts that the resolver chooses: the
    exact name, or else the longest start. Only `./x` and `../x` are not checked against `paths` and `baseUrl`: the
    resolver looks there for `.x`, `.../x` and absolute paths as well.
  - Limits, since a small file could hold up the scan for minutes: 100 targets for one import, 100 different `rootDirs` and
    100 suffixes, 10,000 keys in `exports` or `imports`, 10,000 paths behind one `tsconfig.json`, 1000 behind one package in
    `extends`, 8 marks (`?`, `#`) in a path, 40 links on the way to a file. What has more is refused.
  - A package in `extends` that comes back to itself (since 2026-12-30): `isSafeConfig()` follows `tsconfig` and `main` from one
    directory to the next. With two links to its own directory in a package, the paths doubled at every step, up to the 40 links,
    so one small package held up the scan until the time limit of the file. Now every directory whose `package.json` leads on is
    known by its real path, which also settles case and short names on Windows. Under a second name it makes the `tsconfig.json`
    broken. It is not just skipped, because where `..` or a relative link behind a junction leads depends on the name, so the
    second name would have to be checked as well. The limit of 1000 is for long chains without links: one of 1000 packages took
    about a second, and a real package needs a few steps. What has been accepted for one `tsconfig.json` is not followed again for
    its next `extends`, and all of it together counts against the 10,000. The price: a package whose `tsconfig` and `main` name
    one directory in two ways, by a link or in other case, is refused if the `package.json` in there has one of these fields too.
- **How the lookups were found:** with links to a local pipe under every name that seemed possible, with random repositories,
  and in reviews. The worst holes were names that our code and the resolver read in different ways. The options `symlinks: false`
  and `restrictions` do not keep the resolver from following a link.
- **Why:** links, aliases and `tsconfig` paths can all lead outside. The resolver's own discovery goes on
  above the root and took a `tsconfig.json` from there. A path such as `//server/share/x` opens a network connection, on
  Windows with the credentials of the user. In `oxc-resolver` 11.25.1 a specifier, `paths`, `baseUrl`, `rootDirs`,
  `extends` and `references` reach such a path (tried with a named pipe, `//./pipe/x`); the others only reached local files.
  With a `tsconfig.json` that cannot be parsed, the resolver fails on every import, so such a file is detected, reported and
  left out. Going on to a `tsconfig.json` above it would apply the
  aliases of another project. The resolver gives the same error for a broken alias and a missing package, but
  `findTsconfigSync()` returns `paths` with everything that `extends` adds, as absolute paths. The files themselves have to be
  read before: when it returns, they have been opened. Of two equal keys in a `package.json` the resolver takes the first
  and `JSON.parse()` the last, so a check could be deceived. It refuses a `tsconfig.json` with `extends` or
  `references` given twice, before it opens anything; a test holds that, since a later version might not.
- **Rejected alternatives:** to check only the exact path of an import, since the resolver opens more than that; to list the
  names it tries instead of comparing their start, which would have to be right for every option; to let it search
  `node_modules` and check every package first; the resolver option `tsconfig: "auto"`; its `restrictions` option, which only
  filters results after the file has been opened, and does not know the deny list; resolving `paths` and `imports` by our own
  code, which would lose `customConditions`, `moduleSuffixes` and the choice among `references`; a warning for a
  broken `tsconfig.json` that no import depends on, since it changes nothing.
- **Trade-off:** a directory of a monorepo that is scanned on its own loses its aliases if its `tsconfig.json` extends one
  above; scan the root instead. An alias is also lost if one of its own targets is outside, even where the first target would do, and all of them are
  if `baseUrl` is outside. An import of a directory costs up to 0.5 ms
  more the first time. With the checks for links, a scan of five repositories took up to 16 % longer than before. If a `package.json` is a link to the outside, no import below its directory is resolved. A
  single file in `node_modules` that is a link into the repository is `external` now, like the copy of a package; a link to a
  directory is what counts. The resolver still looks outside in three cases, which no link of the repository decides about, and nothing of it is
  stored: it reads the closest `package.json` above the root if there is none inside; for a package in `extends` it
  searches `node_modules` above the root; and for an alias that names the root itself it looks for `<root>.ts` next to it.
  A link that is swapped between the check and the resolver is followed (see 6). A missing package is `external` even if `paths`
  has the fallback `*`, which matches everything. In `oxc-resolver` 11.25, aliases from project
  `references` do not work if a directory above has `#` in its name.

## 12. Imports are resolved again, all of them, when the tree changes

- **Decision:** the scan hashes the path of every file it meets, the content of `tsconfig*.json`, `jsconfig*.json`,
  `package.json` and, at the root, of `pnpm-workspace.yaml` and `repo-intel.json`, up to 1 MiB, and the stat data of other JSON files. If the hash differs from the one the stored targets were resolved against, all imports in files that were not
  parsed are resolved again from their stored specifier. The stored hash is deleted when a scan writes its
  first file and written back at the end.
- **Since 2027-01-02,** the hash is stored as `INDEXER_VERSION:treeState`, so a new version counts as a change too. Every time that all imports are resolved, the list of configurations that could not be loaded
  (`broken_configs`) is replaced. If nothing differs but files were parsed, what the resolver found broken for these files is added to the list, and nothing is taken out.
- **Why:** a new, deleted or renamed file, a changed `tsconfig.json` or another list of workspace packages affects files that did not change.
  Resolved imports are affected too: a new `utils.ts` takes over from `utils/index.ts`. A missing hash after
  an aborted scan makes the next one repeat the work. Without the version in front of the hash, an update kept the list of an older version, so warnings were missing or not true any more. In a scan that parses
  a few files, the resolver meets only their configurations: to replace the list would lose the others, and to leave it alone would miss a broken `tsconfig.json` that the first import next to it leads to. Stat data alone can miss an edit: on NTFS, more than
  half of 2,000 quick writes of the same length had the same size, mtime and ctime as the one before.
- **Rejected alternatives:** hashing the content of all JSON files (a repository can have thousands of data
  files); parsing the importers again; resolving only `unresolved` imports again (misses
  the case above); tracking which paths each lookup tried (the resolver does not tell).
- **Trade-off:** adding one file to a repository with 30,000 imports takes about 2 s, and the first scan after an update of an older index resolves all imports once too. If the last import that led to a broken configuration is removed, its warning stays until the tree changes. Changes in what is not
  scanned go unnoticed until the tree changes: `node_modules`, for example a package that
  `pnpm install` put there, and ignored files. A `tsconfig.json` can extend a file with another name, for which only
  stat data counts.

## 13. Cycles are strongly connected components

- **Decision:** `findImportCycles()` runs Tarjan's algorithm with an explicit stack and reports each component
  with more than one file, or a file that imports itself. Nodes and edges are read in path order. Type-only
  imports are left out by default.
- **Why:** it is linear and always ends, and a long import chain cannot overflow the call stack. The number of
  elementary cycles can be exponential; the number of components cannot.
- **Rejected alternatives:** listing every elementary cycle; a depth-first search that reports back edges,
  whose result depends on where it starts.
- **Trade-off:** a component says which files are entangled, not which import to remove.

## 14. Export chains follow the module system

- **Decision:** `resolveExportChain()` applies the ECMAScript rules: a named export wins over `export *`,
  `export *` does not pass on `default`, and two different exports reached through `export *` are
  `ambiguous`. A type is only considered if there is no value of that name. Each name is looked up once per
  file, so cycles of barrels end. For the ways between CommonJS and ES modules see 40.
- **Why:** taking the first match would point to a declaration that the program does not use. Types do not
  exist at runtime, so they cannot make a value ambiguous.
- **Rejected alternative:** the TypeScript language service, which the stack rules out.
- **Trade-off:** if a name is not found but the module has `export * from "package"`, the answer is
  `external`: the package may provide it. TypeScript itself reports an error for a type and a value of the same
  name from two `export *`.

## 15. `chunks_vec` is created on demand and kept in step by a temporary trigger

- **Decision:** no migration creates the `vec0` table. `embedPendingChunks()` creates it with the dimensions of
  the model. Each connection with `sqlite-vec` adds a `TEMP` trigger that deletes the vector of a deleted
  chunk, and on opening removes vectors without a chunk, in one statement. `chunks.id` is `AUTOINCREMENT`.
- **Why:** an index has to open, migrate, scan and search without `sqlite-vec`. A stored trigger on a `vec0`
  table makes every deletion fail there with "no such module". The trigger also fires when chunks go with
  their file, so no code path can forget the vector. A connection without the extension leaves vectors behind;
  if ids were used again, such a vector would belong to another chunk.
- **Rejected alternatives:** the table in a migration; a stored trigger; deleting vectors in every function that
  deletes chunks.
- **Trade-off:** vectors of deleted chunks take up space until the index is opened with `sqlite-vec`. That cleanup reads
  all row ids twice, 56 ms for 50,000 vectors. Deleting each by `rowid = ?` would save 25 ms with 10 of them and
  nothing with 1,000.

## 16. Chunks follow symbols and stay under 1000 characters

- **Decision:** a function, class or interface gets a chunk with its JSDoc, a large class one per member, and
  anything over 1000 characters overlapping windows of about 800. Small neighbors are joined. Line ranges are
  those of the source; path, symbol names and, from the second window on, the signature are stored apart as
  `context`. The content hash covers a format version, context and text, and a chunk with the same hash keeps its
  row and its embedding when the file is indexed again.
- **Why:** `all-MiniLM-L6-v2` is meant for about 256 tokens, and the tokenizer silently cuts off everything after 512.
  Measured on 1,763 chunks of real code: 228 tokens in the median, 425 in the 99th percentile, 2 chunks over 512. The first window starts with the declaration, so repeating the signature would only use up tokens.
- **Rejected alternatives:** windows of a fixed size, which cut through functions; one chunk per symbol of any
  size; counting tokens, which would load the model library for every scan.
- **Trade-off:** 42 % of the chunks have more than 256 tokens. Renaming a file embeds its chunks again, because the
  path is part of the context.

## 17. The full-text index is contentless and holds the parts of identifiers

- **Decision:** `chunks_fts` has `content = ''` and `contentless_delete = 1`. The indexer adds the parts of
  compound identifiers to the text; `tokenchars '_$'` keeps the whole ones as well. A stored trigger deletes the
  row with its chunk, and another one forbids changing the content of a chunk in place. A query is reduced to
  letters, digits, `_` and `$`; each term is quoted and joined with `OR`, longer ones also as a prefix. The symbol
  name counts most, then the path.
- **Why:** `getUserName` must be found as such and by `user name`. Deleting from an external-content table needs
  the exact text that was indexed, and a difference leaves ghosts; here the id is enough. With quoted terms no
  query can be a syntax error.
- **Rejected alternatives:** the `trigram` tokenizer (no match under three characters, larger, worse ranking);
  external content; passing the FTS5 syntax through.
- **Trade-off:** no phrases and no operators. `snippet()` does not work without content, so snippets are cut from
  `chunks.text`.

## 18. Embeddings: `Xenova/all-MiniLM-L6-v2`, q8, on the CPU, loaded lazily

- **Decision:** `createTransformersEmbedder()` is the only place that imports `@huggingface/transformers`. It uses a
  pinned revision, `dtype: "q8"`, `device: "cpu"`, `pooling: "mean"` and `normalize: true`. A model that is in the
  cache is opened by its directory. The default batch has 8 chunks.
- **Why:** `onnx-community/all-MiniLM-L6-v2-ONNX` has no q8 file. The defaults of the pipeline are no pooling and no
  normalization. If a cached model is opened by name, version 4.3.2 looks for the tokenizer without regard to
  `cache_dir`, `revision` and `local_files_only`: it asks the network on every start or, with
  `env.allowRemoteModels = false`, goes on without a tokenizer. `ModelRegistry.is_pipeline_cached()` has the same
  flaw. On a Ryzen 5 3550H a chunk takes 77 ms alone and 87 ms in batches of 16 or 32, while memory grows from 286
  to 770 MB.
- **Rejected alternatives:** the option `offline` through `env` and `ModelRegistry`; larger batches; WebGPU.
- **Trade-off:** the directory layout of the library's cache is assumed; if it changes, a cached model is downloaded
  again, and `offline` fails with a clear message. With q8, a vector depends slightly on the other texts in its batch.
  Batches of 8 mean more transactions.

## 19. Embedding is a separate asynchronous step that checks before it writes

- **Decision:** `scanRepo()` stays synchronous and leaves new chunks `pending`. `embedPendingChunks()` reads a batch,
  awaits the embedder without a transaction, and writes the batch in one. It writes a vector only if the chunk
  still exists with the same content hash and is still pending, and only if the index still belongs to the same
  model. Vectors that are not finite or are zero are not stored; the chunk becomes `skipped`. Another model,
  dimension or dtype drops all vectors.
- **Why:** a batch takes most of a second, and a scan must be able to write meanwhile. `vec0` accepts zero and NaN
  vectors, but gives them the distance null, which sorts before every real match.
- **Rejected alternatives:** an asynchronous scan; a transaction around the await; keeping vectors of several models.
- **Trade-off:** work on a chunk that changes during the await is lost. Until the step has run, new code is found by
  text only.

## 20. Hybrid search is reciprocal rank fusion with k = 60

- **Decision:** the score is the sum of 1 / (60 + rank) over both sources. Filters apply inside each source: for
  vectors as `rowid IN (…)`, which `vec0` evaluates before it chooses the nearest. Without usable vectors the
  result has `mode: "fts-only"` and the reason, also if the embedder fails on the query.
- **Why:** BM25 scores and cosine distances have no common scale, ranks do. A filter after the k-NN query could
  leave no results although there are some.
- **Rejected alternatives:** a weighted sum of normalized scores; a limit on the distance (a right answer had 0.75 and
  the best answer to nonsense 0.71).
- **Trade-off:** the vector source returns its nearest chunks even for nonsense; `matchedBy` shows it.

## 21. Citations are checked against the index, not the disk

- **Decision:** `validateCitation()` accepts `path:line`, `path:line-end` or an object, checks the path with
  `RepoPathSchema`, the deny list and `files`, and the lines with `files.line_count`. It returns a result with a code
  and never throws for bad input. A backslash is read as a slash.
- **Why:** a language model writes the citation, so it is untrusted input. A path that is only looked up in a table
  cannot reach the file system.
- **Rejected alternative:** reading the file to compare its text.
- **Trade-off:** after an edit, a citation is right for the version that was scanned last.

## 22. The command line is thin, and reads with `node:util`

- **Decision:** `packages/cli` turns arguments into calls of `@repo-intel/core` and prints the results. `parseArgs`
  reads the options, a table describes the commands, and both the checks and the help come from it. `--json` prints
  one document that was checked against its schema in `contracts.ts`; `stderr` has everything else. Exit codes: 0 done,
  1 failed or a citation that is not valid, 2 wrong usage, 130 interrupted. Options are checked before anything is
  opened. Control characters and direction marks from the repository are printed as `\uXXXX`, which in JSON is the same
  character. `serve` and `mcp` are commands too, but read their own options, since they run until they are stopped and
  print no result. `watch` runs until it is stopped too, but is `index` again and again: it has the options of `index`, prints one result for
  each update, with `--json` on one line each, and ends with 0 after Ctrl+C. `run.ts` loads the servers only when they are called, which a test holds: `search` must not wait for the HTTP
  server and the MCP library.
- **Nobody has to read the output.** A reader of `stdout` that closes it, like `head`, ends a command with 0. `run.ts` ignores `EPIPE` on `stderr` for all commands: a client of
  `serve` or `mcp` may close it after the start, and until M5 the next line of the log ended the server. Other errors of `stderr` still do.
- **Why:** a dozen commands with few options need no framework. A file name or a line of code can contain escape sequences
  that rewrite the terminal. A failed embedding is not a failure of `index`: the index is complete for everything
  else.
- **Rejected alternatives:** `commander` or `yargs`; errors as JSON on `stdout`, which a script could take for a result;
  programs of their own for the servers, as it was before: three names and three ways to start for one index.
- **Trade-off:** no completion for shells. A start takes about 0.4 s, mostly for Node.js and the Zod schemas.

## 23. A scan runs in a child process and leaves out files that crash the parser

- **Decision:** `scanIsolated()` in `packages/core/src/scan` starts `child.ts`, which runs `scanRepo()` with an indexer that notes in a temporary file
  which file it works on: the path, the content hash and the kind of change, without a line end until the file is
  done. If the process ends without a report and an entry has no line end, that file is to blame. The parent stores it
  with `recordUnparsable()`: current stat data and hash, a `parse_error`, no symbols, imports or exports, and chunks of
  its lines. Then it starts another process, which skips the file like any other that has not changed. It gives up after
  50 files, or if the same content crashes twice.
- **Why:** `0xC00000FD` ends the process at once, so only a synchronous write gets out; a message to the parent would
  not. It costs about 8 µs for each parsed file and nothing for the others. The hash makes sure that a file that was
  edited in the meantime is not marked. Because the mark is an ordinary row, no later scan crashes on the file, and
  `finish()` of the last process resolves all imports: the crashed process had cleared `tree_state` with its first
  write, or had written nothing. The counts of the processes are added up, so the result is that of a scan without a
  crash.
- **Left over directories:** the journal is in a `repo-intel-scan-*` directory in the temporary one. A command that is killed, also by
  a second Ctrl+C, cannot remove it, so the next scan does. It takes only directories of the same user that hold nothing but
  journals and have not changed for a week, and deletes the files by name. The journal of a running scan grows every second or is
  given up after 60 s; the week is for one that was halted, or whose computer slept. If it did lose its journal, the scan would end with
  an error and the next one go on. A process number in the name would say more at first sight, but not across containers that share
  the directory.
- **Not blamed:** exit code 1, which is an exception in our own code, `SIGINT`, `SIGTERM` and `SIGHUP`, and Ctrl+C on
  Windows (`0xC000013A`).
- **Rejected alternatives:** `worker_threads` (the overflow ends the whole process, tried with Node.js 26.15.1); a
  process per file; counting brackets before parsing (chains of `a => a =>` or `else if` nest without any); passing
  the names of crashing files to the next process, which would forget them if the user stopped it.
- **Trade-off:** each crash costs about 0.5 s and up to 250 ms of uncommitted work. A process that runs out of memory
  or is killed with `SIGKILL` blames the file it worked on. A file that keeps the parser busy without end holds up the
  scan, and the lock on the index, for 60 s: when the journal has not grown for that long, the parent kills the process
  with `SIGKILL` and marks the file like one that crashes, up to 5 times in a scan. If no file was being worked on, the
  scan fails.

## 24. The index is in `<repo>/.repo-intel`, and only an update writes to it

- **Decision:** the default is `.repo-intel/index.db` with a `.gitignore` of `*`. The directory is on the deny list.
  `index`, `watch` and `POST /api/reindex` refuse to write if the directory, a file of the database or of its lock (see 44), or the `.gitignore` is a link,
  also one that leads nowhere, since writing to that creates its target. They also refuse an `index.db-journal` that names another file, and a lock that is not empty: SQLite would play back
  such a journal and open that file, also on another computer. An ordinary journal is what a process leaves that was killed while it made the index. Everything else
  opens the index read-only, with `trusted_schema = OFF`, and fails if it is missing or has another schema version.
- **Why:** an index next to the code is found without configuration. A repository can come with links, or with an index
  of its own: a link would choose which file is overwritten, and views or triggers could call functions. A question must
  not create an empty index that then answers "nothing found".
- **Rejected alternatives:** a central directory for all repositories; upgrading the schema while reading.
- **Trade-off:** `trusted_schema` stays on while indexing, because the trigger for `vec0` does not work without it. An
  index that comes with a repository can hold wrong answers: index a repository that is not trusted yourself, after
  deleting its `.repo-intel`.

## 25. Updating the index is one function of the core

- **Decision:** the scan in a child process, the place of the index and the embedding of new chunks moved from the CLI to
  `packages/core`. `updateIndex()` does all of it for `index`, `watch` and `POST /api/reindex`, and lets only one update run at a time (see 44). Progress goes to a
  `log` function, and the caller provides the model through `loadEmbedder` and frees it.
- **Why:** the server must survive a file that crashes the parser just like the CLI, and must refuse the same links. Two
  copies would drift apart. `loadEmbedder` runs before any vector is written, so a missing model does not cost the
  vectors of another one.
- **Rejected alternatives:** the server starting the CLI as a process and reading its output; a package of its own for
  three files.
- **Trade-off:** `core` now starts processes and creates the directory of the index.

## 26. Programs that run for long read through `IndexReader`

- **Decision:** the requests of a server share one read-only connection. `read()` runs synchronous queries in one read
  transaction. `use()` is for work that waits, such as embedding a query, and keeps its connection open. `reopen()`
  replaces the connection; the old one is closed after its last use. A reindex calls it, and so does a read that finds
  another file in the place of the index.
- **Why:** in WAL mode a connection sees every commit, so without the transaction a scan could delete a chunk between
  finding and reading it. A plain `close()` after a reindex would break requests that are waiting. Where an open file can
  be deleted, a connection would go on showing an index that is gone.
- **Rejected alternatives:** opening the index for every request, which loads `sqlite-vec` each time; one long
  transaction, which would show old data and keep the WAL from shrinking.
- **The search stays synchronous.** Measured with 1775 files and 48,093 chunks, about 27 times the chunks of this repository, on a Ryzen 5 3550H,
  with random vectors: a search by words takes 23 ms (median) and 20 at once 0.6 s; with vectors 134 ms and 3 to 3.5 s. Other requests get
  through between two searches: `/api/health` waited 0.2 to 0.6 s. One person at one machine does not notice that. Worker threads
  would need a connection, `sqlite-vec` and a way to abort for each of them.
- **Trade-off:** each read costs a `stat` of the file. On Windows an index cannot be deleted while a server has it open.

## 27. MCP: SDK v2, both protocols, six tools that only read

- **Decision:** `createRepoIntelMcpServer(context)` registers the tools and resources and knows no transport.
  `serveStdio()` from `@modelcontextprotocol/server/stdio` and `createMcpHandler()` call it as their factory, the latter
  for every request; what is expensive is in the context, which `openContext()` makes once. The option `legacy` stays at
  its default (`serve` for stdio, `stateless` for HTTP), so clients that open with `initialize` work as well as those of
  2026-07-28. Roots, sampling, logging and HTTP+SSE are not used. Lists are wrapped in an object: `{ symbols: [...] }`.
  In the stdio program, `console` writes to `stderr`.
- **Why:** version 2.6.0 asks the factory for a server for each HTTP request, so a server that owned the database would
  open it each time. For older clients the SDK wraps a result that is not an object as `{ result: … }`, so the two
  protocols would see different shapes. One line on `stdout` that is not JSON-RPC breaks the connection.
- **Errors:** wrong input is a tool result with `isError`, which a model can read and correct. The SDK would send the
  message of any exception; ours are sent only if they are about the input, and the rest goes to the log, because it can
  name files of the machine.
- **Rejected alternatives:** a tool that reindexes (a client could make the server work for minutes, and without it all
  tools can be marked as read-only); downloading the embedding model in a server, which would block a question on the
  network.
- **Trade-off:** clients are not told when the index changes. `repo-intel://graph` is refused over 1,000,000 characters
  instead of being cut, since a part of a graph gives wrong answers.

## 28. `explain_with_llm`: code is fenced with a random tag, and citations are checked

- **Decision:** the code comes from the index, at most 30 pieces and 40,000 characters. Each piece is between
  `<untrusted_code_NONCE>` tags with 128 random bits, made for each request; the nonce and everything that looks like
  such a tag is replaced in the code. The path stands inside the fence. The system prompt says that nothing in there is an
  instruction. The reply is JSON with an answer and citations; those in the text of the answer are added. Each goes
  through `validateCitation()` and is returned as verified or rejected.
- **Why:** comments and file names are written by whoever wrote the repository. A fixed tag could be closed by the code. A
  reader trusts a citation in the text as much as one in the list. `.env` files cannot get to the model, because they are
  not in the index, and the deny list is applied again in case the index came with the repository.
- **Settings:** the key, the service and the model come from the environment, and none has a default: code only goes where
  the user has said. Redirects are refused, and errors of the service are reported without its text, which can repeat the
  key.
- **Rejected alternatives:** an SDK of a provider; `response_format`, which not every compatible service knows; dropping
  invalid citations silently.
- **Trade-off:** a fence lowers the risk of prompt injection, it does not remove it: the answer stays untrusted. A verified
  citation says that the lines exist, not that they support the answer.

## 29. Hono 5, with the MCP handler mounted directly

- **Decision:** `hono` 5.0.5 and `@hono/node-server` 2.2.0. The route is `app.all("/mcp", (c) => mcp.fetch(c.req.raw))`.
  `@modelcontextprotocol/hono` is not installed.
- **Why:** version 2.0.2 of the adapter has the peer dependency `hono@^4.11.4`. It only adds a function that creates an
  app with `Host` and `Origin` checks and a body parser. Those checks ignore the port, so a page of any other program on
  this machine would pass. `createMcpHandler()` takes and returns the objects of the Fetch API, as Hono does.
- **Rejected alternatives:** installing the adapter against its peer range; `hono` 4.13.28 for its sake.
- **Trade-off:** the SDK handler checks neither `Host` nor `Origin` itself, so our middleware has to come first. Tests
  send both to `/mcp`.

## 30. The HTTP server trusts the machine, but not the browser on it

- **Decision:** it always listens on `127.0.0.1`. Every request needs a `Host` header with a loopback name and the right
  port. A request with an `Origin` needs that of the server or one given with `--cors-origin`, which accepts only origins
  on this machine. This holds for all routes, not only for `POST` and `/mcp`. There is never a wildcard for CORS, and it
  allows `GET` and `POST` only: `DELETE` ends an MCP session, and there are none (the SDK answers it with 405). Bodies
  are limited to 1 MiB, unknown query parameters of the API are refused, and all answers have a CSP, `nosniff` and `no-store`. The CSP allows
  nothing, except for the page itself (see 39).
- **Why:** any website can send requests to `127.0.0.1`. With DNS rebinding the browser even lets it read the answers,
  which hold source code; only the `Host` header gives it away. One rule for all routes cannot be forgotten on a new one.
- **Errors** have a code and a message. A `PathError` repeats the path as it was sent, never the resolved one. A
  `ZodError` is 400 only for input; if an answer does not match its contract, that is our mistake, and a 500.
- **Reindex:** one at a time, the next gets 409, also while another program updates the index (see 44). The answer comes when it is done. After an error on a request that can
  have a body the connection is closed, because the rest of the body may not have been read.
- **Rejected alternatives:** a token, which every local client would have to be given; `--host` for other addresses; a
  queue of reindex requests.
- **Trade-off:** any program of any user on this machine can read the index and use the configured language model.

## 31. The browser gets the contracts through an entry point of their own

- **Decision:** `@repo-intel/core` also exports `./contracts` and `./terminal`. The web UI imports nothing else from it, and a
  test over its sources enforces that. The client checks every answer with its Zod schema.
- **Why:** the main entry point loads `node:sqlite`, `oxc-parser` and `sqlite-vec`. A bundler would have to prove that all of
  it is unused. `contracts.ts` only imports `zod`, `terminal.ts` nothing.
- **Rejected alternatives:** types only, which would show a page of another version wrong data without a word; a copy of the
  schemas; a package of its own for one file.
- **Zod without code from text:** in a browser, `contracts.ts` sets `jitless`. Otherwise Zod tries `new Function()` once. The
  policy of the page refuses that, which costs nothing, but the browser reports a violation at every start, and a real one could
  hide behind it.
- **Trade-off:** the page contains Zod. An import added to `contracts.ts` can break it, which the test reports.

## 32. The web UI: Solid 2, Vite 8 and Tailwind 4, without a router or a store

- **Decision:** `solid-js` and `@solidjs/web` 2.0.6, `@solidjs/vite-plugin` 3.0.1, `vite` 8.4.6, `tailwindcss` 4.3.5 configured
  in CSS. A request is an async `createMemo()` under `<Loading>` and `<Errored>`; `load()` aborts it when it is out of date. A
  reindex raises one number, `revision`, which all of these memos read. The views stay mounted and are hidden.
- **Why:** with async memos the old content stays until the new one is there, and a change lands as a whole. Views that stay
  keep their results and the graph its position. Forms are read when they are sent, so typing causes nothing.
- **Untrusted text:** names, code, comments and messages are text nodes. Direction marks are shown as `\u202e`. The page has no
  `innerHTML`, `href` or `src` of its own, which a test checks. The built page has a Content-Security-Policy as a second line.
- **Rejected alternatives:** `createEffect()` with `fetch`; a router, as long as nobody needs links to a view.
- **Trade-off:** the state of the page is lost on reload. The page itself is only tested by `pnpm e2e`, which needs browsers (see 37).

## 33. The graph: Cytoscape.js, and ELK in a worker of its own

- **Decision:** `elkjs` 0.12.2 arranges the files in a Web Worker, and Cytoscape.js 3.35.1 draws them where it says. Up to 300 files with 750 imports ELK
  uses its normal settings, up to 2000 files with 4000 imports the placement `SIMPLE` with a thoroughness of 1. More
  is not drawn. `cose` can be chosen for up to 300 files; it runs a few steps per frame and stops after 8 s. Selecting
  a file only changes classes and never starts a layout. A layout that is out of date is stopped by ending the worker, but
  not before the worker has answered once.
- **Since 2026-12-29,** a repository with more than 100 indexed files starts without a graph, and type-only imports are left out until the user asks for them (see 47). The limits here are the same.
- **Why:** measured with Node.js on a Ryzen 5 3550H, for graphs with 2.4 imports per file:

  | Files | ELK   | ELK, quick | `cose`, 1000 steps |
  | ----- | ----- | ---------- | ------------------ |
  | 300   | 1.0 s | 0.4 s      | 3.4 s              |
  | 600   | 2.9 s |            | 12 s               |
  | 1000  | 8.4 s | 1.9 s      | 31 s               |
  | 2000  | 25 s  | 3.8 s      |                    |

  The imports count at least as much as the files. A later measurement with a less friendly graph, in which one import in twenty
  goes back and many skip layers (Node.js, two at a time on the same machine):

  | Files | Imports | ELK    | ELK, quick     |
  | ----- | ------- | ------ | -------------- |
  | 300   | 720     | 2.2 s  |                |
  | 300   | 1200    | 5.3 s  | 2.1 s          |
  | 300   | 2400    | 15.9 s |                |
  | 300   | 3000    |        | 7.6 s          |
  | 1000  | 2400    |        | 3.9 s          |
  | 1000  | 5000    |        | 15.7 s         |
  | 2000  | 4800    |        | 12.4 s         |
  | 2000  | 8000    |        | more than 25 s |

  In Chromium, 1800 files with 3800 imports took 13.6 s and 2000 with 5000 took 24.9 s, and the page stood still for 1 to 1.3 s
  in between. For `cose` the imports hardly matter: it compares all pairs of files in each step.

  So `cose` is no way out for large graphs. The number of its steps cannot be planned either: in a page in the background, a
  step took four times as long as in Node.js. Only a clock keeps the promise.

  Firefox 155 loses the whole tab if a worker has to end while it still reads the 1.6 MB of ELK; without automation the page
  stopped at the same point. It happened when the filter was changed while the first graph was arranged: in 18 of 27 tries on
  a busy machine, and in none of 23 after the change.

- **Files that are not indexed** (declaration files, JSON) are counted on their own. As long as everything fits, they are drawn like the others. If
  not, they are the first to go, because nothing is known of what they import, and the page says how many are missing. The list next to the graph still counts them, the file that the graph is around stays in any case, and to open one narrows the filter until it is drawn.
- **Rejected alternatives:** `cytoscape-elk` 2.4.0, which runs ELK in the page, cannot be stopped, does not handle its errors
  and brings `elkjs` 0.9.3; `cose` as the fallback for more than 300 files; `stress` of ELK (32 s for 300 files).
- **Trade-off:** about 30 lines of our own instead of the adapter. The lines are drawn straight, not along the routes of ELK.
  Cytoscape.js adds the elements in the page, which takes up to a second for 1500 files. `elkjs` is licensed under EPL-2.0
  or GPL-3.0-or-later, the other libraries in the page under MIT. The worker is used unchanged and stays a file of its own in `dist`, but its small
  `elk-api.js` is bundled into the script of the page. The published package has the license and says where the source is (see 38).

## 34. During development, the web UI reaches the API through the proxy of Vite

- **Decision:** `vite` and `vite preview` listen on `127.0.0.1` and pass `/api` on to the server. A request whose `Host` is a
  loopback name with the port of the page gets the name of the server instead, and loses its `Origin` if that is exactly the
  page. Every other `Host` and `Origin` goes through unchanged. Whoever only uses the page needs none of this: `repo-intel serve --ui`
  serves it (see 39).
- **Why:** for the browser, page and API have one origin, so no CORS is needed. A browser sends `Origin` with every `POST`, and
  the server refuses one that it does not know. Dropping it always would let any website start a reindex through the proxy:
  that of another website therefore gets to the server, which answers 403. Vite refuses a rebound domain itself, but lets any
  IP address, any port and `*.localhost` through. The server is stricter, and has to see the `Host` for that.
- **Rejected alternatives:** `changeOrigin` of the proxy, which hides every `Host` from the server and leaves the check to the
  settings of Vite; `--cors-origin` as the normal way.
- **Trade-off:** two processes. Behind a
  forwarded port with another number, or opened to the network with `--host`, the page gets 403 from the API.

## 35. Imports of workspace packages lead to their sources

- **Decision:** if an import would be `external`, `ast/workspace.ts` checks whether it names a package that the
  repository declares as its own, and `ast/package-entry.ts` reads from its `package.json` which file is meant. A path in
  `dist` is replaced by the one in `src` that it is made from. `oxc-resolver` finds the extension, `resolveInRepo()` has
  the last word. Imports that are `builtin` or `unresolved` stay as they are, and so do those that an alias or the package of the file itself resolves.
- **Installed packages:** where an import leads to a source without an installation, it leads there with one as well, built or not. If a link in `node_modules` leads to a package of the workspace, its source is
  looked for in the same way first, and what `oxc-resolver` finds only counts if there is none. Until M5 it was the other way round. Between `install` and `build`, `main` names a file that is not there yet, so the
  import led to an `index.js` or `index.d.ts` next to the `package.json`, if there was one, and stayed there until the tree changed.
- **What is installed decides which package is meant,** not its name: with `"lib": "link:../fork"` or `"other": "workspace:fork@*"` it is `fork`. A link to the outside is `external`. A link into a directory of the package that has
  the name means that package, since pnpm links to the build if `publishConfig.directory` names it. If `node_modules` itself is a link to the outside, as in a second working tree that shares it, nobody looks into it, and names count as after a clone.
- **More is found with an installation** in a few cases: a package behind a `#name` of `imports`, a specifier with `?url`, a name that two packages share, and an `index` where `main` names a build
  directory other than `dist`. As with every change in `node_modules`, the index notices it when the tree changes (see 12).
- **Files next to each other:** `x.ts` comes before `x.js`, since the second is often made from the first. `index.cjs` and `index.mjs` that are there come before an `index.ts`, because then they are written by hand.
- **Package managers:** the tests have the same monorepo for npm, Yarn with links and with Plug'n'Play, Bun with isolated installs and pnpm, after a clone, installed and built.
- **Why:** after a clone nothing is installed or built, and the target would be in `dist`, which is on the deny list. In
  typescript-eslint this hid 1,016 of 6,471 imports, 19 % of those inside of the repository, so dependents and impact were
  incomplete. The entry of a package is checked before anything touches the disk, so this step never looks into `dist`, and a
  build does not change the result.
- **Packages:** the list `packages` of `pnpm-workspace.yaml`, or else `workspaces` of the `package.json` at the root. The
  root itself is a package too. If two packages have the same name, both are left out, also for imports of themselves, and
  the root is no exception. Patterns can have `*`, `**` and `!`; their order does not matter. With any other pattern, or
  YAML that is not a plain list of strings, there are no packages, and the scan warns about the file. Links and denied
  directories are not entered. Every manifest goes through `resolveInRepo()` and may have up to 1 MiB.
- **Templates:** if the closest `package.json` of the importer is not a package of the workspace, and has the imported one
  among its dependencies without `workspace:`, `link:` or `file:`, the import stays `external`. The templates of
  `create-vite` want `vite` from the registry, not the one next to them. The same holds if that `package.json` cannot be
  read or has the imported name itself, and for a copy that is installed in `node_modules`.
- **`exports`:** a string, conditions, or subpaths, with the rules of Node.js for exact keys, `*` and `null`. The conditions
  are `node`, `default` and `import` or `require`. `types` comes second, since it can name a declaration file next to the
  code. Arrays, a mix of both kinds of keys and everything else that is unknown lead nowhere. Without `exports`: `module` and
  `main` (for `require` the other way round), or `index.js` if there is neither, then `types` and `typings`. A target has to
  start with `./`, which is added to `main` and the like, and must not contain `..`, `\`, `:`, `?`, `#` or control characters.
- **`dist`:** `dist/x` and `dist/src/x` lead to `src/x`. That is enough for hono, typescript-eslint, vite and trpc. None of
  them has `dist/esm`, `dist/cjs` or `dist/types`, so there is no rule for these.
- **Rejected alternatives:** taking `dist` off the deny list (generated code in every search, and nothing to find before a
  build); letting `oxc-resolver` read `exports`, with an alias for `dist` (it would follow `main` before anyone could check
  it); `src/index` for every package, which finds about 57 % of these imports; `outDir` of `tsconfig.json`, which names
  another directory in trpc and none in vite; a YAML parser for one list; `path.matchesGlob()`, which has no exclusions and
  is busy for more than 6 s with a pattern of 29 characters.
- **Trade-off:** a build that does not map `src` to `dist` file by file is not understood: `vite/module-runner` stays
  `external`. Nor are `lib` and `build` replaced, or conditions such as `source` known. A package of the workspace that wants
  another version from the registry gets the local one until it is installed. Packages are looked up at the start of every
  scan, because only there can a slow search be told from a file that hangs: about 0.7 ms each, 0.2 s for the 286 of vite. An
  import that names a package but no file in it costs 0.4 ms instead of 0.01 ms. A file of 2 MiB made of nothing else would
  exceed the 60 s of 23 and be left out.

## 36. The server listens on port 4783 by default

- **Decision:** `repo-intel serve` uses port 4783 unless `--port` names another, and so does the proxy of the web UI
  unless `VITE_API_TARGET` does. The number is written in both places, since `args.ts` of the server would bring the whole
  server into the configuration of Vite; a test holds that of the server.
- **Why:** it was 4317, the standard port of OpenTelemetry (OTLP over gRPC). Whoever runs a collector could not start the
  server, and programs with OpenTelemetry would have sent their data to it. 4783 lies in a range that IANA lists as
  unassigned (4775-4783, registry of 2026-12-24).
- **Rejected alternatives:** 4318, which is OTLP over HTTP; 49152 and above, from which Windows takes ports for outgoing
  connections; port 0 by default, since the web UI has to know the address.
- **Trade-off:** unassigned does not mean unused, and Windows can be set up to take ports for outgoing connections from
  1024 on. If the port is taken, the server says so and ends; `--port` helps. Scripts and MCP clients that name the
  old port have to be changed.

## 37. End-to-end tests: Playwright as a library, real signals, and `strace` for links

- **Decision:** `playwright` 1.63.0, pinned, is a dev dependency of `web` and runs under `node:test`, without its own test
  runner. `pnpm e2e` builds the page and opens it twice: from the server itself, as `serve --ui` does, and through `vite preview` in
  front of it. The same scenarios run in Chromium, Firefox and WebKit, each in a browser of its own. A test fails if the page throws, writes an error to the
  console, asks another host or breaks its own policy. That the policy works is shown by code that a test
  puts into the page: each attempt has to be reported as refused, and none may have an effect. If the page does not open, the test
  shows what the browser and the server have seen of each request.
- **Signals** are tested with processes in a group of their own, so that a test sees whether one is left behind. For a second
  signal, something has to hold up the first: the process that scans is halted with `SIGSTOP`, or the embedding library is
  replaced by one that never finishes loading. Both servers answer a second signal, whichever it is, with exit code 130. On
  Windows these tests are skipped: there a signal ends a process at once, and Node.js cannot send Ctrl+C.
- **Links on Linux:** nothing there notices a mere look, as the pipe on Windows does. So `links.test.ts` runs the resolver, the
  path inputs and a scan under `strace`, for the same links, and follows every path that was given to the system. In CI the
  test fails without `strace`; elsewhere it is skipped.
- **CI:** Linux, Windows and macOS with the lowest supported Node.js, a token that can only read, no secrets, and actions
  pinned by commit. The browsers are downloaded in a step of their own, since the package has no install script, and
  `allowBuilds` stays as it is. `pnpm audit` is a job of its own, so that a new advisory does not hide whether the code works.
  If the tests of one package fail, those of the others and `pnpm test:package` still run, and the job fails all the same.
- **Why:** the page, the signals and everything on Linux had never been run by a test. The first runs found a tab lost in
  Firefox, a violation of the policy at every start, and an import that leads to a wrong file on Linux.
- **The package** is tested as it is installed: `pnpm test:package` packs it, adds it to an empty directory outside of this repository,
  and runs `index`, `search`, `watch`, `diff`, `serve --ui` and `mcp` there. Only this shows a forgotten `.ts` or a missing dependency.
- **Rejected alternatives:** `@playwright/test`, a second test runner next to `node:test`; the development server of Vite,
  which has no policy; the browser tests as a part of `pnpm test`, which would then need 1.2 GB of browsers everywhere;
  inotify for links, which does not tell of a `stat`.
- **Trade-off:** the graph is a canvas, so only the size and the number of its pixels are checked, not what it shows. WebKit is
  not Safari. The pinned actions have to be updated by hand.

## 38. One package is published, built by `tsc` and a script

- **Decision:** `@laden-st/repo-intel` holds all of it, with `repo-intel` as its only command and nothing to import. `packaging/build.ts`
  makes it in `dist/npm`: `tsc` with `rootDir: packages` writes `lib/core`, `lib/mcp`, `lib/server` and `lib/cli`, the built page goes to
  `lib/web/dist`, and `"@repo-intel/core"` becomes the path of its file. The directories lie to each other as in `packages`, so the same
  code finds the page and the process that scans in both. The script parses every file again and fails if an import leads nowhere.
- **Name:** it was `repo-intelligence` until 2026-12-27, and never published. npm knows no package of that name, nor `repo-intel`, but `@metaframelabs/repo-intelligence` and `@ekaone/repo-intel` are there
  for a similar purpose, and `repointel` differs from `repo-intel` only in the hyphen. In the scope of the organization `laden-st`, which belongs to the owner, the name of the command can stay the
  name of the package. The packages in this repository keep the scope `@repo-intel`; none of them is published on its own. `publishConfig.access` is `public`, because npm takes a package with a scope for a private one.
- **Versions:** the dependencies have the exact versions that are installed here. An installation does not see our lockfile, and the
  checks in front of `oxc-resolver` were made for one version (see 11). `VERSION` in `core/src/version.ts` is the only place for our own.
- **Licenses:** ours is MIT. `THIRD_PARTY_NOTICES` is made by the build and has every library that is in the page, as Vite reports it, Tailwind,
  and what Cytoscape.js contains of others: that was looked up by hand for one version, and the build fails for another. It holds
  the text of the EPL-2.0 and the address of the source of `elkjs` in exactly this version. The build also fails for a library
  with a license that nobody has looked at.
- **Why:** nobody wants the core without the program so far, and five packages would have to be published in step. `tsc` is
  there already, and stack traces stay readable. Without an explicit `rootDir` it wrote next to the sources.
- **`private: true`** was in this manifest so that nobody published by mistake. It was taken out on 2026-12-28 to prepare the release of 0.1.0; `publishConfig.access: "public"` stays.
  The manifests at the root and in `packages/*` keep `private: true`, since none of them is meant for npm.
- **How it gets to npm:** 0.1.0 was published by hand; the plan for the next versions is in 48.
- **Rejected alternatives:** a bundler for the code of Node.js, which would have to leave out three native libraries and
  `child.ts`; the root as the package, with a second list of all dependencies; `bundledDependencies`, which would put packages into
  `node_modules` of the package.
- **Trade-off:** an installation needs about 500 MB, most of it for the ONNX runtime, which comes for all systems and once more for
  browsers. `onnxruntime-node` and `protobufjs` have install scripts that are not needed; on Linux the first would download
  CUDA. `allowBuilds` forbids both here, but that does not hold where the package is installed, so the README asks for
  `--ignore-scripts`. With exact versions, a fix in a dependency needs a new version of ours. Both of the packages named above also
  have a command `repo-intel`, so npm installs only one of the three globally.

## 39. `serve --ui` serves the page from a fixed list

- **Decision:** `UI_FILES` in `server/src/ui.ts` names five routes, each with its file and type. They are read into memory at the start,
  and a request never becomes a path. Everything else stays 404. The built files have no hash in their names, so the list is
  part of the code; the build fails if Vite makes a file that is not in it. Without `--ui` there is no page.
- **Policy:** the answer to `/` is the only one that may run scripts and start a worker, both from this server alone. It cannot be framed. Its
  scripts and styles are no pages, and keep `default-src 'none'` like the API and every refusal; for the worker of ELK, that is the policy it runs
  under. `PAGE_DIRECTIVES` is the only copy: the configuration of Vite takes it from there for `vite preview`.
- **Checks:** `Host` and `Origin` are checked for the page as for the API, because it is one more route of the same app. Page and API have one
  origin, so no CORS is needed.
- **Why:** one command and one process. A list cannot be led out of its directory by `..`, `%2f`, a link or another
  spelling of a name, so nothing of that has to be checked. The page is off by default, since an MCP client does not need it.
- **Rejected alternatives:** `serveStatic` of Hono, which makes a path from the request; reading the directory at the start, which would
  serve whatever lies there; hashes in the names, which only help caches, and `no-store` forbids those; a second port for the page, which would need CORS.
- **Trade-off:** 2.3 MB of memory, and the page is sent again at every start. After a new build, the server has to be started again.

## 40. CommonJS exports are read from the assignments at the top level

- **Decision:** `ast/commonjs.ts` goes through the statements of a file in order and follows `module.exports = …`,
  `module.exports.x = …` and `exports.x = …`, also in chains (`exports = module.exports = …`) and behind `const x =`. What a later
  assignment replaces is dropped. The properties of an object that is assigned are exports. No column is new.
- **Objects:** `module.exports`, `exports` and every variable at the top level that gets an object literal are followed as what they hold, so
  `exports.x` counts only as long as `exports` is what the file exports, and `const api = { a }; api.b = b; module.exports = api` has `a` and `b`.
- **Names:** all of a file is the export `module.exports`, the name that Node.js uses for it between both kinds of modules. An import of
  `default` leads there, unless there is an `exports.default`: that comes first for compilers and bundlers, though not for
  Node.js. `require()` asks for the same name, and gets the namespace `*` if the other file is an ES module. `export = x` and
  `import x = require()` of TypeScript are the same two things and get the same name. Only the name after `export =` is followed, not what is in a literal.
- **Re-exports:** `require("./x")`, `require("./x").y` and names that were bound to them at the top level, by `const x =` or
  `const { y } =`, are stored like `export { y } from "./x"`. `module.exports = require("./x")` and `...require("./x")` are stored like
  `export *` as well.
- **Symbols:** a value that is written in the assignment itself is listed as a symbol, as `export const` or `export default` would be. Of the
  properties of an object only functions and classes are, like the members of a class. Such a value can have the name of something else in the
  file (`function get() {}`, `exports.get = () => {}`), so for a CommonJS file the declaration in the lines of the export is taken first.
- **From one object into another:** `Object.freeze({ … })` and the like are read as the object in them, and `{ ...base, a }` takes over what is known of `base`. In one file, 100,000 properties at most are taken over like this.
- **The same value twice:** `exports.b = exports.a` leads to the declaration of `a` by its name. If the file has something else of this name, or `a` is not exported any more, `b` has no declaration, because it would be the wrong one.
- **Which files:** those without any `export`. An `import` does not matter, since compilers let both stand together.
- **Why:** without this, an export chain ended at every CommonJS file, and functions such as `exports.find = function () {}` were in no
  list of symbols. Compilers announce every name with `exports.a = exports.b = void 0`; that is an export without a declaration, until a later statement says more.
- **Rejected alternatives:** `cjs-module-lexer` of Node.js, a new dependency that only gives names, without lines or origin; rows for
  `default` in every CommonJS file, which the source does not have; any assignment anywhere in the file, which would take
  `exports` of a wrapper function or an unused branch for ours.
- **Trade-off:** not seen are assignments in a function, an `if` or a `try`, what `Object.assign(exports, …)` and
  `Object.defineProperty(exports, …)` add, `__exportStar()`, wrappers such as UMD, and properties of a function that was declared first. These
  names are `not-found`, and so are names that are numbers. What `Object.assign({ … }, other)` adds to a new object is missing as well. In 794 installed files (4220 names), no name was found that is not there at
  runtime. If several declarations share a line, the wrong one can be shown. An ES module with `export { f as "module.exports" }` gets a `default` that it does not have. If two spread
  modules have the same name, the answer is `ambiguous`, while at runtime the last one wins; a property of the object itself always comes
  first, also if it stands before the spread. `require("./x").default` of a file without one leads to all of it, not to nothing.

## 41. The graph can show only what is around a file

- **Decision:** the page keeps the files within k imports of one file, with k from 1 to 4: those that it reaches by its imports, and those that
  reach it. The way never turns around. All imports between these files are drawn. It is worked out in the page (`selectAround()`), which has the whole
  graph already, so the API did not change.
- **Since 2026-12-29,** it is also how a file is opened from the start screen, with k = 1 (see 47).
- **With the other controls:** choosing it clears the path filter, which afterwards applies to what is around the file. Selecting another
  file in it changes nothing, so that the picture stays; a file that is not drawn there takes over with the same distance when it is opened. Nothing is faded meanwhile.
- **Why:** in a graph of 1000 files, one file and what it has to do with others cannot be found by looking. A directory as the filter cuts off exactly
  the imports that lead out of it.
- **Rejected alternatives:** every file within k steps in any direction, which at k = 2 brings in all files that share a helper such as
  `utils/index.ts`; following the selection, which would arrange the graph again at every click; a parameter of the API, which would need another request for
  something that is known.
- **Trade-off:** around a file that hundreds of others import, even one step can be too much to draw. The page says so, and a filter helps.

## 42. `repo-intel.json` can only leave out files

- **Decision:** one optional file at the root with one setting, `exclude`: up to 1000 patterns in the syntax of `.gitignore`, in 64 KiB at most. It is
  asked after the deny list and every `.gitignore`, and never instead of them, so a `!` in a `.gitignore` does not bring back what it leaves out. Any other
  key is an error, and so are patterns that start with `!`. The file is found through `resolveInRepo()`; a link to the outside is not followed.
- **If it cannot be used,** the scan fails and the index stays as it was. Going on without it would index more than was asked for.
- **Patterns that never match** are errors as well: a backslash, which people on Windows write between names, `.` or `..` as a name, an empty text, and
  `#` at the start. `.gitignore` passes over them in silence.
- **Tree state (see 12):** its content counts, not its timestamps, so an edit in place is always noticed. **It needs no other `INDEXER_VERSION`** (the `"7"` of M4b is for CommonJS, see 40): the file decides which files
  have rows, not what is in them. A file that is left out is removed like a deleted one, and one that comes back is parsed like a new one. Import
  targets do not depend on it at all: an import of a file that is left out leads there all the same, as with `.gitignore`. A test compares every table after such edits
  with an index that was made from the start. Without the file, the tree state is the same as before, so existing indexes stay valid.
- **Why:** test data or old packages that are committed cannot be left out with `.gitignore`. The file comes with the repository, which may not be trusted, so it must not be able to
  do more than that: no deny list, no network, no language model, no place for the index.
- **Rejected alternatives:** a setting to include files, or to turn off `.gitignore`; a file in `.repo-intel`, which is not committed; `!` for exceptions, which would only take back
  the patterns before it, but is hard to tell from a way around the deny list; a skip reason of its own, since `detail` already names the file.
- **Trade-off:** a pattern can be made to take very long, like one in a `.gitignore`. The process that scans is then stopped after 60 s.

## 43. git reads commits, and nothing else

- **Decision:** `repo-intel diff` compares the working tree with a commit and lists what depends on the changes. It uses three commands of git: `rev-parse`,
  `merge-base` and `ls-tree` (and `ls-files` for a sparse checkout). They run in a new temporary directory with a `config` that we write, and with copies of `HEAD` and the
  branches and tags. Of the repository itself, git only opens `.git/objects`. The files of the working tree are read and hashed by our own code, through `resolveInRepo()`.
- **Why not the settings one by one:** the documentation of git 2.55 was searched for all that can start a program or open another place. For what `git diff` does, these are `core.fsmonitor`,
  `core.hooksPath` and `hook.<name>.command` (`post-index-change`), `diff.external`, `diff.<driver>.command`, `diff.<driver>.textconv`, `filter.<driver>.clean` and `.process`, `core.pager`,
  `pager.<command>`, `core.attributesFile`, `core.excludesFile`, `core.worktree`, `diff.orderFile`, the settings of every submodule, and for a missing object in a partial clone also
  `remote.<name>.url` with `protocol.ext.allow`, `core.sshCommand`, `core.gitProxy` and `credential.helper`. The names of filters and drivers are up to the repository, so `-c` cannot turn them
  off without knowing them, and `.git/info/attributes` is always read. `include.path` cannot be turned off at all: it opens `//server/share/x`, on Windows with the credentials of the
  user (tried with a named pipe). git itself says that a `.git` that is not trusted has to be cloned first. So git does not get to see it.
- **Once more by name:** every call still has `--no-pager`, `--no-replace-objects` and `-c` for `core.fsmonitor`, `core.hooksPath`, `core.attributesFile`, `core.excludesFile`, `core.pager`, `core.sshCommand`,
  `protocol.allow`, `gc.auto`, `maintenance.auto` and `core.multiPackIndex` (a file of it can name packs elsewhere). All variables `GIT_*` are removed from the environment, for example those of a hook, and
  `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_ATTR_NOSYSTEM`, `GIT_NO_LAZY_FETCH`, `GIT_ALLOW_PROTOCOL`, `GIT_OPTIONAL_LOCKS` and `GIT_TERMINAL_PROMPT` are set.
  `--no-ext-diff` and `--no-textconv` are not there, since none of these commands makes a diff. Lists come with `-z`.
- **What git could follow is checked first:** a link anywhere in `objects` or among what is copied is refused, and so is `objects/info/alternates`, however it is spelled. The list of the newer format for branches (`reftable/tables.list`) may only have names of files in its own directory. If `.git` is a file, it is followed only for a linked
  working tree: to a directory `worktrees/<name>` on a drive of this computer, without a link on the way, that names this working tree in turn.
- **The program** is searched in `PATH` by our own code: Windows would first take a `git.exe` from the current directory. Relative entries and those in the repository do not count, such as `node_modules/.bin`.
- **The name of a commit** may have `~2` and `^` at its end, but cannot start with `-` or `^`, and has no `..`, `:`, `{`, spaces or wildcards. It also comes after `--end-of-options`. Later commands only get the
  hash that git gave back.
- **What counts as a change:** staged or not. `--base main` compares with the last common commit, so that what others did on `main` does not count. A file has not changed if the commit has it with the line ends of Unix and the disk with those of Windows, nor if its name
  differs in case only, except on Linux. New is what is in the index of repo-intel but not in the commit; files that `.gitignore` names are in neither. For a deleted file, the relative imports that lead nowhere now are followed,
  since the index has already forgotten the target.
- **Rejected alternatives:** `git diff` or `git status` with everything turned off by name, see above; to read objects and packs with our own code; a copy of the index of git, which would be faster, but can name paths outside
  and makes git look at the working tree, also through links; a tool for MCP or a route of the HTTP server, which nobody asked for: a request would start processes.
- **Trade-off:** all source files are read, about 0.9 s for this repository. Not supported, each with a message: objects that are borrowed from another repository, a `.git` of a submodule, a directory below the top of the working tree. git
  still parses the objects of a repository that is not trusted: at most 60 s for each command and 128 MiB of file names, about a million files. Copies made with Git LFS or `working-tree-encoding` always count as changed. A new file that is not in the index of repo-intel yet is not listed.
  Aliases that led to a deleted file are not followed.

## 44. `watch` starts an update, and an update locks the index

- **Decision:** `watchIndex()` runs `updateIndex()`, waits until the system reports a change, and runs it again. What was reported only decides whether to start; the scan always looks at the whole repository. It starts when
  nothing has changed for 0.2 s, or after 2 s if there is no end to it, and pauses for as long as the last update took (2 s at most), so that it does not work all the time.
- **What does not start one:** names on the deny list, so also `.repo-intel`; what the last scan has left out as ignored; an index in another place of the repository, and the temporary files of a scan; and new content of files that
  are neither source code nor JSON, `.gitignore` or `pnpm-workspace.yaml`. That a file appears or disappears always counts, because an import can lead to it. The patterns are not evaluated again:
  the result of the scan has the list. If that list changes, one more update follows, since something may have been missed.
- **The lock:** `updateIndex()` takes it, so it holds for `index`, `watch` and `POST /api/reindex` alike. It is an exclusive transaction on an empty database next to the index, `index.db-lock`. A link to an index has the same lock as the index. The system gives it back however
  the process ends, unlike a file that only has to exist. `index` fails at once if the lock is taken, the server answers 409, and `watch` tries again every second.
- **Embedding** does not hold up new code: after a change, it stops at the end of the batch, and goes on after the next scan. If there is no model, `watch` says so once and goes on without.
- **On Linux,** `tree-watcher.ts` watches each directory by itself, without links and without what is ignored or cannot be read. Before every update it goes through all of them again and knows each by its inode and its time of birth, so that nothing is lost
  if a directory was replaced. With `recursive`, Node.js 26.15 does watch what a link leads to, wherever that is, and goes on with the old directory after such a replacement; both were seen in the first review. A test looks into
  `/proc/self/fdinfo` to see what is watched. Windows and macOS report a whole tree and do not follow links. Every 5 s, all systems check whether the repository is still the same directory.
- **On macOS,** a write to a file can be reported as if the file were new: FSEvents can still say `Created`, and libuv makes a `rename` of that. So new content of a file like `README.md` can start an update, which finds nothing. CI has
  shown it. It is not ignored, because a new `types.d.ts` that an import leads to looks the same, and so does a file in the place of a directory that was moved away. With a check for "is an ordinary file now", the index stayed wrong
  in both cases. To tell them apart, `watch` would have to remember all files that are not indexed.
- **Problems:** the first update has to succeed, as with `index`. Later ones are only logged, since the next change is another chance, for example while someone edits `repo-intel.json`. If the repository is gone, `watch` ends with 1,
  and `updateIndex()` does not bring it back as an empty one. If only the process that scans was ended, the scan is tried again.
- **Why:** a rescan without changes takes about half a second, so there is no need to work out from single reports what has happened, which differs between systems and is never complete.
- **Rejected alternatives:** `chokidar`, a new dependency for what Node.js can do; polling, which costs the half second again and again; a lock that `watch` keeps all the time, so that nobody else could update;
  a file with the number of a process, which means nothing in another container or after a restart; `serve --watch`: run both next to each other, readers see every update.
- **Trade-off:** on Linux, one watch is needed for each directory, and the system limits their number (`fs.inotify.max_user_watches`). If there are not enough, `watch` ends with the error `ENOSPC`. In WSL2, changes below `/mnt` are not reported. After a second Ctrl+C the
  lock is free, although the process that scans may need a moment to end; SQLite keeps their writes apart. Whoever calls `scanRepo()` or `scanIsolated()` directly has to take care of the lock.

## 45. Lint and format rules: what was taken from another project

- **Decision:** from the configuration of a Next.js project, `oxlint` got the plugins `promise` and `jsx-a11y`, `consistent-type-imports` and an error for every `oxlint-disable` comment that is
  not needed, and `oxfmt` got `sortImports` with its default groups. Our categories, all of them errors, the plugin `node` and `ignorePatterns` stay. No new dependency.
- **Why:** they cost next to nothing: two fixes, and another order of imports in 18 files. `promise` and `jsx-a11y` have nothing to report with the options below, and are there for what comes. Warnings would not do: `oxlint` ends with 0, so CI would pass.
- **Options:** imports of `*.css` need no comment. `promise/always-return` leaves out the last callback of a chain, whose result nobody uses. `control-has-associated-label` leaves out `<option>`, which can
  have its text in `value`, on top of the elements that it leaves out by default; the option replaces that list, so it is repeated.
- **Rejected alternatives:**
  - `inline-type-imports`: Node.js strips `import { type A } from "./a.ts"` to an import without names, and still loads `a.ts`. `import type` is gone completely.
  - `func-style`: ordinary functions are fine here; it wanted to change 628 of them.
  - `singleQuote`: 167 files and 7,741 lines for another look, among them all that guard paths, git and the lock.
  - `consistent-type-definitions`: 141 times `type` for `interface`, 25 of them in those files, and nothing found.
  - `prefer-tag-over-role`: wants an `<img>` for the element that holds the graph, and an `<output>` for each `role="status"`. The end-to-end tests look for these roles.
  - The plugins `react`, `nextjs` and `vitest`, for libraries that are not used here. All that `react` reported in our Solid code was wrong.
- **Postponed:** rules that need types. They need `oxlint-tsgolint`, a new dependency. An older version of it, tried once, had 106 reports without those for `test()` of `node:test`, 28 of them outside of tests. The
  most useful ones are the async listeners in `mcp/src/stdio.ts` and `server/src/run.ts`, whose promise nobody handles. Nothing in them is known to fail; if it did, the process would end with 1 and a stack trace.
- **Trade-off:** a comment that describes a file needs an empty line before the first import, or it moves with that import. `sortImports` changes the order in which modules are loaded. None of those that
  changed places depends on it: while they load, they only set constants. The one cycle of our own, `commonjs.ts`, `modules.ts` and `symbols.ts` in `core/src/ast`, was not changed. It is there only with type-only imports (`repo-intel cycles --include-type-only`),
  because the way back to `commonjs.ts` is an `import type`, and none of the three calls another while it loads. The only import for its effect alone is `styles.css`.

## 46. `oxlint` and `oxfmt` run before every commit

- **Decision:** `.githooks/pre-commit` runs `oxlint` and `oxfmt --check` for the whole repository, and there is no commit if one of them finds something. The script `prepare`, which `pnpm install` runs, sets
  `core.hooksPath` of this repository to `.githooks`. Where there is no git repository, git says so and the installation goes on.
- **Why:** `bd0837d` was committed with a file that `oxfmt --check` refuses. Both together take less than 2 s, so there is no need to look only at what has changed.
- **Not through pnpm:** `pnpm lint` ends with an error if Node.js is older than `engines` asks for, and git takes the one that it finds first in `PATH`. The two programs were tried with 22.23.2, 24.18.0 and 26.15.1.
- **Rejected alternatives:** `husky` and `lint-staged`, two dependencies for one line of shell; to format in the hook and add the result to the commit, which would also add what someone left out of it on purpose;
  type checks and tests, which take too long for every commit and run in CI.
- **Trade-off:** the files in the working tree are checked, not what is staged. They differ if only a part of a file is added, and then only CI sees it. `git commit --no-verify` goes around the hook. `core.hooksPath` replaces `.git/hooks`.

## 47. The page starts with what matters, and shows how to ask

This changes what the page shows first (see 33 and 41). The limits for drawing and the way around a file stay as they are there.

- **Type-only imports are off in the page.** One switch, `includeTypeOnly`, is for the graph, the cycles and the inspector, and starts as `false`. The page has always sent it with each request, so no contract changed: `/api/graph`, `/api/deps`, `/api/dependents`
  and `/api/impact`, the commands and MCP still count these imports by default, and cycles still do not (see 13).
- **What that hides is said:** the counter of files without imports and the list of cycles name it. A selected file that is not in the graph gets a message and the button "Show type-only imports". Only files that are not indexed can disappear like that, since every
  indexed file is in the graph.
- **Start here:** with more than 100 indexed files, the page shows three lists of 10 rows at most instead of the graph, and ELK does not run: files that nothing imports, the most used files, and the largest folders. A file opens the graph with what is within 1 import of it, a folder becomes the
  filter, and "Show full graph" is disabled above 2000 files or 4000 imports. An open graph stays open until the user goes back.
- **The first list is a guess,** and says so. Tests, `*.config.*` and the directories `test`, `tests`, `__tests__`, `e2e` and `scripts` are left out, because nothing imports them anyway.
- **Folders:** one that holds at least 80 % of the files makes way for those in it, as often as needed, if these hold at least half of its files. Otherwise a monorepo would only have `packages/`.
- **Examples in Search and Symbols:** the page makes up to 3 queries of the names of files that it knows from the graph, and keeps those that have a result. It asks when the view is opened, and again only after a reindex. Search is asked with `ftsOnly=true&limit=1`, since anything else can
  load the embedding model.
- **Why:** types are erased, and with them the graph had more lines and cycles that do not exist at runtime. A graph of hundreds of files takes seconds and answers no question. An empty search form does not say that any word is enough, or that a symbol is found by its beginning.
- **Rejected alternatives:** other defaults in the API, which would change the answers for everyone who uses it; a switch for the graph and another for the inspector; 2 imports around a file, which can be most of the repository if many import it; a route or a field of the API for examples; fixed
  examples, which would mostly find nothing.
- **Trade-off:** the inspector and `repo-intel impact` can give different numbers for the same file until the box is ticked. The filter looks for a part of the path, so the folder `src/` also brings `examples/x/src/`. Up to 3 requests are made that nobody has asked for. A click on an example is an
  ordinary search, which can load the model.

## 48. Releases are staged by GitHub Actions, and published by the owner

- **Decision (2026-12-29):** a workflow, `.github/workflows/publish.yml`, builds and tests the package and hands it to npm with `npm stage publish`. It signs in with trusted publishing (OIDC), so there is no token. The version becomes public only when the owner approves it with a second factor, on npmjs.com or with
  `npm stage approve`. The same workflow makes the release on GitHub with `--draft`, and the owner publishes that too.
- **State:** the workflow is there since `58a5770`. It ran for the first time for the tag `v0.2.0` on 2026-12-29, run [52513028721](https://github.com/laden-st/repo-intel/actions/runs/52513028721), and all three jobs passed. The owner approved the staged package on npmjs.com with the second factor; `npm stage approve` was not tried. npm made a provenance for 0.2.0 (SLSA v1), which
  names the workflow, the tag and the commit.
- **The setting on npmjs.com** (Trusted Publisher) only allows `npm stage publish`. It is made on the day of the release, because it expires if the first successful publication does not follow within 2 days. npm does not check it when it is saved, so a mistake shows only in the workflow.
- **Why:** 0.1.0 was published by hand from this machine. Now what is published comes from a commit that anybody can look up, and still nothing becomes public without a yes of the owner, which the approval is.
- **What it needs:** npm 11.15.0 or newer; Node.js 26.15.1 brings 11.21.3. `id-token: write` in the workflow, the exact name of its file on npmjs.com, and the second factor for the account.
- **Rejected alternatives:** `npm publish` in the workflow, where a tag is enough to make a version public; a GitHub Environment with an approval, a second one for the same step; a trial version `0.2.0-rc.1`, which would stay on npm for good; a token of npm as a secret.
- **Trade-off:** all of this could only be tried with a real release, so its first run was the release of 0.2.0. If the setting is wrong, it can probably be changed: npmjs.com showed a button "Edit" for it on 2026-12-29, which was not tried. From the documentation of npm it is not clear whether staging alone counts as the first successful publication, or only
  the approval, so both should happen on the same day, as they did for 0.2.0.
