import { statSync } from "node:fs";

import { openExistingIndex } from "./location.ts";
import type { OpenDatabaseOptions, OpenedDatabase } from "./open.ts";
import { withSnapshot } from "./transaction.ts";

/**
 * A read-only connection to an index for a program that runs for long. Another process may write to the
 * index, or replace its file, in the meantime.
 */
export interface IndexReader {
  /** Runs queries on one state of the index, whatever is written meanwhile. `fn` must be synchronous. */
  read<T>(fn: (opened: OpenedDatabase) => T): T;
  /** Like `read()` for work that waits. The connection stays open for it, but the index can change. */
  use<T>(fn: (opened: OpenedDatabase) => Promise<T>): Promise<T>;
  /** Opens the index again. What is still running finishes with the old connection. */
  reopen(): void;
  close(): void;
}

interface Connection {
  opened: OpenedDatabase;
  /** Tells the file from another one that was put in its place. */
  file: string;
  users: number;
  isRetired: boolean;
}

function closeIfUnused({ opened, users, isRetired }: Connection): void {
  if (isRetired && users === 0) opened.db.close();
}

/** Closes a connection, as soon as nobody uses it. */
function retire(connection: Connection): void {
  connection.isRetired = true;
  closeIfUnused(connection);
}

/** Fails if there is no index. */
export function openIndexReader(
  location: string,
  options: Pick<OpenDatabaseOptions, "vectorExtension"> = {},
): IndexReader {
  let current = connect();

  function connect(): Connection {
    const opened = openExistingIndex(location, options);
    return { opened, file: identify(location) ?? "", users: 0, isRetired: false };
  }

  function reopen(): void {
    const next = connect();
    retire(current);
    current = next;
  }

  function getCurrent(): Connection {
    // Where an open file can be deleted, this connection would show the deleted index for ever.
    const file = identify(location);
    if (!current.isRetired && file !== undefined && file !== current.file) reopen();
    return current;
  }

  return {
    read(fn) {
      const { opened } = getCurrent();
      return withSnapshot(opened.db, () => fn(opened));
    },
    async use(fn) {
      const connection = getCurrent();
      connection.users++;
      try {
        return await fn(connection.opened);
      } finally {
        connection.users--;
        closeIfUnused(connection);
      }
    },
    reopen,
    close: () => retire(current),
  };
}

function identify(location: string): string | undefined {
  const stats = statSync(location, { bigint: true, throwIfNoEntry: false });
  return stats && `${stats.dev}:${stats.ino}`;
}
