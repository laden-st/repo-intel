import type { Database } from "./sqlite.ts";

/**
 * Runs `fn` in a write transaction: commits when it returns, rolls back when it throws.
 * `fn` must be synchronous. Transactions do not nest.
 */
export function withTransaction<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    assertSynchronous(result);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite may already have rolled back by itself (disk full, I/O error).
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Runs `fn` on one state of the database, so that several queries agree although another connection
 * writes in between. `fn` must be synchronous and only read. Inside a transaction it just runs.
 */
export function withSnapshot<T>(db: Database, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN");
  try {
    const result = fn();
    assertSynchronous(result);
    return result;
  } finally {
    if (db.isTransaction) db.exec("COMMIT");
  }
}

/** What an async callback does after its first `await` would happen outside the transaction. */
function assertSynchronous(result: unknown): void {
  if (result instanceof Promise) throw new TypeError("A transaction needs a synchronous callback");
}

export interface TransactionBatch {
  /** Runs `fn` atomically: when it throws, only its own changes are undone. It must be synchronous. */
  run<T>(fn: () => T): T;
  /** Commits what has been done so far if the current transaction is old enough. */
  commitIfDue(): void;
  commit(): void;
}

/**
 * Groups many small units of work into transactions of about `maxDurationMs`. A commit rewrites
 * every index page it touched, so one per file would take longer than the work itself. The limit is
 * a duration, not a count, because other processes cannot write in the meantime.
 */
export function createTransactionBatch(db: Database, maxDurationMs: number): TransactionBatch {
  let openedAt: number | undefined;

  const commit = (): void => {
    if (openedAt === undefined) return;
    openedAt = undefined;
    db.exec("COMMIT");
  };

  return {
    run(fn) {
      if (openedAt === undefined) {
        db.exec("BEGIN IMMEDIATE");
        openedAt = performance.now();
      }
      db.exec("SAVEPOINT unit");
      try {
        const result = fn();
        assertSynchronous(result);
        db.exec("RELEASE unit");
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK TO unit; RELEASE unit");
        else openedAt = undefined;
        throw error;
      }
    },
    commitIfDue() {
      if (openedAt !== undefined && performance.now() - openedAt >= maxDurationMs) commit();
    },
    commit,
  };
}
