# Decisions

## 1. Node runs the TypeScript sources directly

- **Decision:** no build step. Packages export `./src/index.ts`, imports carry the `.ts` extension, and
  `tsc` 7 only type-checks. `erasableSyntaxOnly` keeps out syntax that Node cannot strip.
- **Why:** nothing to rebuild between an edit and a test run, and stack traces point at the sources.
- **Rejected alternative:** compiling to `dist` with project references.
- **Trade-off:** Node does not strip types inside `node_modules`, so publishing a package will need a
  build. No enums, no parameter properties.

## 2. `Database` is imported from `node:sqlite` in one file, as `DatabaseSync`

- **Decision:** `packages/core/src/db/sqlite.ts` re-exports `DatabaseSync` under the name `Database`;
  everything else imports it from there.
- **Why:** on Node 26.15 both names are the same class, but `@types/node` 26.6 only declares
  `DatabaseSync`.
- **Rejected alternative:** augmenting the `node:sqlite` module types ourselves.
- **Trade-off:** one extra file, to be deleted once the typings declare `Database`.

## 3. Schema grows by migrations, one slice at a time

- **Decision:** `PRAGMA user_version` counts the migrations applied. Version 1 creates `files`, version 2
  `symbols`, `imports`, `exports` and `index_state`. An index with a higher or a negative version is
  refused.
- **Why:** tables for chunks and embeddings depend on code that does not exist yet.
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
  row. Savepoints are grouped into transactions of about 250 ms. Syntax errors are returned and stored;
  exceptions abort the scan. Stat data, removals and `indexer.finish()` share one last transaction.
- **Why:** `node:sqlite` and `oxc-parser`'s `parseSync` are synchronous. A file's row and the data
  derived from it change together, so an interrupted scan resumes where it stopped. The scanner does not
  depend on the parser. Every commit rewrites the index pages it touched: with one per file, commits took
  two thirds of a first scan. `temp_store = MEMORY` keeps the savepoint journal off the disk.
- **Rejected alternatives:** one transaction per file (slow); one for the whole scan (an interruption loses
  everything, and other processes cannot write); batches of a fixed number of files (the lock could be held
  for long); treating an indexer exception as a syntax error (hides bugs).
- **Trade-off:** a killed process loses up to 250 ms of work. A scan blocks the event loop, so a server will
  have to run it in a worker thread.

## 6. Path inputs are checked before and after `realpath`; the scan follows no links

- **Decision:** `resolveInRepo()` checks confinement and denied names on the path as written, then again
  on its real path. On Windows it also rejects any colon that does not follow a leading drive letter. The
  scan skips every symlink and junction.
- **Why:** the first check keeps the process from probing paths outside the root or opening UNC
  connections. The second catches links and Windows aliases: `.env::$DATA` opens `.env`. A link target
  inside the repository is indexed under its own path anyway.
- **Rejected alternative:** a single check on the real path.
- **Trade-off:** source reachable only through a link is not indexed. A link swapped in between the check
  and the read is not detected; that takes an attacker who can already write to the repository.

## 7. Denied names cannot be overridden; `.gitignore` is respected on top

- **Decision:** the deny list in `policy.ts` applies to the scan and to path inputs. `.gitignore` files
  inside the root are applied through the `ignore` package, with the deepest file taking precedence and
  letter case ignored except on Linux. A directory whose `.gitignore` cannot be read or is over 1 MiB is
  skipped as a whole, and a scan fails if that is the root. On Windows, trailing dots and spaces are dropped
  before a name is checked, because Windows drops them too: `dist.` opens `dist`.
- **Why:** a secret must stay out even when it is committed. Build output that `.gitignore` names is
  noise.
- **Rejected alternative:** the deny list alone, which would index `coverage/` or generated clients.
- **Trade-off:** `.env.example` and a file named `.environment.ts` are denied too. `.git/info/exclude`,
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
  `module.exports` is not an export, so an export chain that enters a CommonJS file ends as `not-found`.
  A file with a syntax error has no rows at all, because the parser returns no tree for it.

## 11. `oxc-resolver` finds, `resolveInRepo()` decides

- **Decision:** every path the resolver returns goes through `resolveInRepo()`. A path outside the root or
  denied by name is never stored: the import is `unresolved` if the specifier was a path and `external`
  otherwise. A relative or absolute specifier that leaves the root is rejected before the resolver runs. The
  closest `tsconfig.json` is searched by our own code, up to the root, and passed explicitly.
- **Why:** links, aliases and `tsconfig` paths can all lead outside. The resolver's own discovery goes on
  above the root and took a `tsconfig.json` from there. A specifier such as `//server/share/x` would open a
  network connection. With a `tsconfig.json` that cannot be parsed, the resolver fails on every import, so
  such a file is detected, reported and left out.
- **Rejected alternatives:** the resolver option `tsconfig: "auto"`; its `restrictions` option, which does not
  know the deny list.
- **Trade-off:** the resolver itself reads `package.json` files and what `tsconfig.json` names in `extends` or
  `paths`, also outside the root; nothing of it is stored. An alias that leads nowhere looks like a missing
  package and is `external`. `jsconfig.json` is not read. In `oxc-resolver` 11.25, aliases from project
  `references` do not work if a directory above has `#` in its name.

## 12. Imports are resolved again, all of them, when the tree changes

- **Decision:** the scan hashes the path of every file it meets and the stat data of every JSON file. If the
  hash differs from the one the stored targets were resolved against, all imports in files that were not
  parsed are resolved again from their stored specifier. The stored hash is deleted when a scan writes its
  first file and written back at the end.
- **Why:** a new, deleted or renamed file or a changed `tsconfig.json` affects files that did not change.
  Resolved imports are affected too: a new `utils.ts` takes over from `utils/index.ts`. A missing hash after
  an aborted scan makes the next one repeat the work.
- **Rejected alternatives:** parsing the importers again; resolving only `unresolved` imports again (misses
  the case above); tracking which paths each lookup tried (the resolver does not tell).
- **Trade-off:** adding one file to a repository with 30,000 imports takes about 2 s. Changes in what is not
  scanned go unnoticed until the tree changes: `node_modules`, for example a workspace link created by
  `pnpm install`, and ignored files.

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
  `ambiguous`. Each name is looked up once per file, so cycles of barrels end.
- **Why:** taking the first match would point to a declaration that the program does not use.
- **Rejected alternative:** the TypeScript language service, which the stack rules out.
- **Trade-off:** if a name is not found but the module has `export * from "package"`, the answer is
  `external`: the package may provide it.
