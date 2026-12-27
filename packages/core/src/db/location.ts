import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import type { RepoRoot } from "../fs/paths.ts";
import { openDatabase, type OpenDatabaseOptions, type OpenedDatabase } from "./open.ts";

const DIRECTORY = ".repo-intel";
const FILE = "index.db";

/**
 * Where the index of a repository is. Fails if the default place leads out of the repository. `dbPath`
 * is another place, chosen by whoever runs the program. It may go through links, and the result does not.
 */
export function locateIndex(root: RepoRoot, dbPath: string | undefined): string {
  if (dbPath !== undefined) return withoutLinks(resolve(dbPath));
  const directory = join(root.path, DIRECTORY);
  const file = join(directory, FILE);
  // A repository can come with links here. Following them would let it choose a file to write to. The
  // journal is used while a new database is not in WAL mode yet.
  const files = [file, `${file}-lock`].flatMap((name) =>
    ["", "-wal", "-shm", "-journal"].map((suffix) => `${name}${suffix}`),
  );
  for (const path of [directory, ...files]) existsAndIsNoLink(path);
  return file;
}

/** SQLite puts its files next to the real one. The lock has to be there too, whatever the way to it. */
function withoutLinks(location: string): string {
  const directory = dirname(location);
  if (!lstatSync(location, { throwIfNoEntry: false })) {
    return existsSync(directory)
      ? join(realpathSync.native(directory), basename(location))
      : location;
  }
  try {
    return realpathSync.native(location);
  } catch (error) {
    throw new Error(`${location} is a link that leads nowhere`, { cause: error });
  }
}

/** Looks at the path itself, not at what it leads to. Fails if it is a link. */
function existsAndIsNoLink(path: string): boolean {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats?.isSymbolicLink()) {
    throw new Error(`${path} is a link. Remove it, or choose another place with --db`);
  }
  return stats !== undefined;
}

/** Makes sure that the directory of the index exists. In the default place, `locateIndex()` comes first. */
export function prepareIndexDirectory(location: string, isDefault: boolean): void {
  mkdirSync(dirname(location), { recursive: true });
  if (!isDefault) return;
  // The index holds the code of the repository and is large: it should not be committed.
  const ignoreFile = join(dirname(location), ".gitignore");
  if (!existsAndIsNoLink(ignoreFile)) writeFileSync(ignoreFile, "*\n");
}

/** Opens an existing index for reading only. */
export function openExistingIndex(
  location: string,
  options: Pick<OpenDatabaseOptions, "vectorExtension"> = {},
): OpenedDatabase {
  if (!existsSync(location)) {
    throw new Error(`There is no index at ${location}. Run "repo-intel index" first`);
  }
  return openDatabase(location, { ...options, readOnly: true });
}
