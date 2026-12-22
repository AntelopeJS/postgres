import type { PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";

import { QualifiedName } from "./identifier";
import { AcquireClient } from "../../connection";

const BEGIN = "BEGIN";
const COMMIT = "COMMIT";
const ROLLBACK = "ROLLBACK";
const UNLIMITED_STATEMENT_TIMEOUT = "SET LOCAL statement_timeout = 0";
const TRANSACTION_PROLOGUE = [BEGIN, UNLIMITED_STATEMENT_TIMEOUT];

const TABLE_LOCK_NAMESPACE = "antelopejs:converge:table:";
const TRY_TABLE_LOCKS_SQL =
  "SELECT bool_and(pg_try_advisory_xact_lock(hashtextextended(key, 0))) AS locked FROM unnest($1::text[]) AS key";

/** The pause before a lock held for an index build is tried again; it doubles up to the longest. */
const FIRST_PAUSE_MS = 10;
const LONGEST_PAUSE_MS = 500;

export interface LockRow {
  locked: boolean;
}

const ABORTED_TRANSACTION = new Error(
  "PostgreSQL client discarded: its migration transaction could not be rolled back",
);

export function Describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function MigrationError(
  schemaName: string,
  statement: string,
  cause: unknown,
): Error {
  return new Error(
    `Migrating schema '${schemaName}' failed on statement: ${statement} — ${Describe(cause)}`,
    { cause },
  );
}

/** Runs each statement on its own, in order, naming the one that failed. */
export async function RunEach(
  client: PoolClient,
  schemaName: string,
  statements: readonly string[],
): Promise<void> {
  for (const statement of statements) {
    try {
      await client.query(statement);
    } catch (err) {
      throw MigrationError(schemaName, statement, err);
    }
  }
}

async function Rollback(client: PoolClient): Promise<boolean> {
  try {
    await client.query(ROLLBACK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs work as one transaction on one client, held for its duration.
 * Nothing in between may touch the pool, and a client whose `ROLLBACK` missed is destroyed.
 */
export async function InTransaction<T>(
  schemaName: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await AcquireClient();
  let result: T;
  try {
    await RunEach(client, schemaName, TRANSACTION_PROLOGUE);
    result = await work(client);
    await RunEach(client, schemaName, [COMMIT]);
  } catch (err) {
    const rolledBack = await Rollback(client);
    client.release(rolledBack ? undefined : ABORTED_TRANSACTION);
    throw err;
  }
  client.release();
  return result;
}

export function LockKey(namespace: string, name: string): string[] {
  return [`${namespace}${name}`];
}

export function TableLockKey(schemaName: string, table: string): string[] {
  return LockKey(TABLE_LOCK_NAMESPACE, QualifiedName(schemaName, table));
}

/**
 * Takes the lock an index phase holds on each table it is building on, or answers false at once.
 *
 * No DDL may meet a running index build of the same table. It would wait for the build holding a
 * snapshot, the build ends by waiting for every older snapshot, and PostgreSQL kills one of the
 * two; until then the waiting DDL also holds back every read and write queued behind it.
 */
export async function TryTableLocks(
  client: PoolClient,
  schemaName: string,
  tables: readonly string[],
): Promise<boolean> {
  if (tables.length === 0) {
    return true;
  }
  const keys = tables.flatMap((table) => TableLockKey(schemaName, table));
  const result = await client.query<LockRow>(TRY_TABLE_LOCKS_SQL, [keys]);
  return result.rows[0].locked;
}

/**
 * Runs work until it answers that it got the lock an index build may hold, pausing in between. The
 * work ends its transaction and gives its client back before it answers false, because any wait
 * inside PostgreSQL may hold a snapshot, which the build would wait for in turn.
 */
export async function RetryWhileLocked(
  work: () => Promise<boolean>,
): Promise<void> {
  let pause = FIRST_PAUSE_MS;
  while (!(await work())) {
    await delay(pause);
    pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
  }
}
