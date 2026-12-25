import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { openDatabase, type OpenedDatabase, type RepoRoot } from "@repo-intel/core";

const DIRECTORY = ".repo-intel";
const FILE = "index.db";

/** Where the index is. Fails if the default place leads out of the repository. */
export function locateIndex(root: RepoRoot, db: string | undefined): string {
  if (db !== undefined) return resolve(db);
  const directory = join(root.path, DIRECTORY);
  const file = join(directory, FILE);
  // A repository can come with links here. Following them would let it choose a file to write to. The
  // journal is used while a new database is not in WAL mode yet.
  const files = ["", "-wal", "-shm", "-journal"].map((suffix) => `${file}${suffix}`);
  for (const path of [directory, ...files]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`${path} is a link. Remove it, or choose another place with --db`);
    }
  }
  return file;
}

/** Makes sure that the directory of the index exists. */
export function prepareIndexDirectory(location: string, isDefault: boolean): void {
  mkdirSync(dirname(location), { recursive: true });
  if (!isDefault) return;
  // The index holds the code of the repository and is large: it should not be committed.
  const ignoreFile = join(dirname(location), ".gitignore");
  if (!existsSync(ignoreFile)) writeFileSync(ignoreFile, "*\n");
}

/** Opens an existing index for reading only. */
export function openExisting(location: string): OpenedDatabase {
  if (!existsSync(location)) {
    throw new Error(`There is no index at ${location}. Run "repo-intel index" first`);
  }
  return openDatabase(location, { readOnly: true });
}
