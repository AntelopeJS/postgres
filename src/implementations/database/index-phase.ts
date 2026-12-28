import type { PoolClient } from "pg";

import { Logger } from "../../logger";
import { ReadTables } from "./introspect";
import { ShareReads } from "./shared-read";
import { SchemaName } from "./identifier";
import type { TablePlan } from "./ddl";
import { PlanIndexStatements } from "./convergence";
import {
  AcquireClient,
  Query,
  RegisterBeforeDisconnect,
} from "../../connection";
import {
  Describe,
  LockKey,
  type LockRow,
  RetryWhileLocked,
  RunEach,
  TableLockKey,
} from "./converge-client";

const INDEXES_LOCK_NAMESPACE = "antelopejs:converge:indexes:";
const TRY_INDEXES_LOCK_SQL =
  "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked";
const TABLE_LOCK_SQL = "SELECT pg_advisory_lock(hashtextextended($1, 0))";
const UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtextextended($1, 0))";
const CANCEL_BACKEND_SQL = "SELECT pg_cancel_backend($1)";
const BACKEND_PID_SQL = "SELECT pg_backend_pid() AS pid";
const UNLIMITED_SESSION_STATEMENT_TIMEOUT = "SET statement_timeout = 0";
const RESTORE_SESSION_STATEMENT_TIMEOUT = "RESET statement_timeout";

interface PidRow {
  pid: number;
}

/**
 * A background index phase, queued or running: its backend while it has one, whether to stop, and
 * whether to keep the indexes its definition lacks, since another process may run a newer one.
 */
interface IndexBuild {
  pid: number;
  isStopping: boolean;
  keepsUndeclared: boolean;
}

/** The index statements a table needs. */
interface TableIndexing {
  readonly table: string;
  readonly statements: readonly string[];
}

const INDEX_BUILD_STOPPED = new Error(
  "PostgreSQL index build stopped: the adapter is disconnecting",
);

const ReadShared = ShareReads(INDEXES_LOCK_NAMESPACE);

const indexBuilds = new Set<IndexBuild>();
const indexPhases = new Set<Promise<void>>();

function ReportIndexBuilds(schemaName: string, applied: number): void {
  if (applied === 0) {
    return;
  }
  Logger.Info(
    `converged the indexes of schema '${schemaName}' in ${applied} statements`,
  );
}

async function PlanIndexPhase(
  client: PoolClient,
  schemaName: string,
  plans: readonly TablePlan[],
  keepsUndeclared: boolean,
): Promise<TableIndexing[]> {
  const tables: TableIndexing[] = [];
  const names = plans.map((plan) => plan.table);
  const actuals = await ReadTables(client, schemaName, names);
  for (const [position, plan] of plans.entries()) {
    const statements = PlanIndexStatements(
      schemaName,
      plan,
      actuals[position],
      keepsUndeclared,
    );
    if (statements.length > 0) {
      tables.push({ table: plan.table, statements });
    }
  }
  return tables;
}

/** Whether the read shared by every schema that is starting shows this one's indexes all built. */
async function AreIndexesConverged(
  schemaName: string,
  plans: readonly TablePlan[],
): Promise<boolean> {
  const tables = await ReadShared(schemaName);
  return plans.every((plan) => {
    const actual = tables?.get(plan.table);
    return (
      actual !== undefined &&
      PlanIndexStatements(schemaName, plan, actual, false).length === 0
    );
  });
}

/**
 * Runs a table's index statements one by one, holding the lock that keeps the table from being
 * altered meanwhile, and stopping between two when shutdown asked it to. Waiting for that lock is
 * safe: whatever else holds it is DDL that took `TryTableLocks`, which waits for no build.
 */
async function RunIndexStatements(
  client: PoolClient,
  build: IndexBuild,
  schemaName: string,
  { table, statements }: TableIndexing,
): Promise<void> {
  const key = TableLockKey(schemaName, table);
  await client.query(TABLE_LOCK_SQL, key);
  for (const statement of statements) {
    if (build.isStopping) {
      throw INDEX_BUILD_STOPPED;
    }
    await RunEach(client, schemaName, [statement]);
  }
  await client.query(UNLOCK_SQL, key);
}

async function TryIndexesLock(
  client: PoolClient,
  key: readonly string[],
): Promise<boolean> {
  const result = await client.query<LockRow>(TRY_INDEXES_LOCK_SQL, [...key]);
  return result.rows[0].locked;
}

/** Converges the indexes under the schema's indexes lock, or answers false when another holds it. */
async function BuildIndexesLocked(
  client: PoolClient,
  build: IndexBuild,
  schemaName: string,
  plans: readonly TablePlan[],
): Promise<boolean> {
  const key = LockKey(INDEXES_LOCK_NAMESPACE, schemaName);
  await client.query(UNLIMITED_SESSION_STATEMENT_TIMEOUT);
  const isLocked = await TryIndexesLock(client, key);
  if (isLocked) {
    const tables = await PlanIndexPhase(
      client,
      schemaName,
      plans,
      build.keepsUndeclared,
    );
    for (const table of tables) {
      await RunIndexStatements(client, build, schemaName, table);
    }
    await client.query(UNLOCK_SQL, key);
    ReportIndexBuilds(
      schemaName,
      tables.reduce((total, table) => total + table.statements.length, 0),
    );
  }
  await client.query(RESTORE_SESSION_STATEMENT_TIMEOUT);
  return isLocked;
}

function AsError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(Describe(cause));
}

async function BackendPid(client: PoolClient): Promise<number> {
  const result = await client.query<PidRow>(BACKEND_PID_SQL);
  return result.rows[0].pid;
}

/**
 * Runs the index phase on a client of its own, answering false when it has to be tried again
 * because another process holds the lock; a failure destroys the client, which releases the
 * session lock with it.
 */
async function RunIndexPhase(
  build: IndexBuild,
  schemaName: string,
  plans: readonly TablePlan[],
): Promise<boolean> {
  const client = await AcquireClient();
  let isDone: boolean;
  try {
    build.pid = await BackendPid(client);
    isDone = await BuildIndexesLocked(client, build, schemaName, plans);
  } catch (err) {
    client.release(AsError(err));
    throw build.isStopping ? INDEX_BUILD_STOPPED : err;
  } finally {
    build.pid = 0;
  }
  client.release();
  return isDone;
}

/**
 * Runs the index phase once the one queued before it settled, unless shutdown came first. While
 * another process holds the lock it pauses, with no client, and tries again.
 */
async function RunQueuedIndexPhase(
  schemaName: string,
  plans: readonly TablePlan[],
  previous: Promise<void> | undefined,
): Promise<void> {
  const build = { pid: 0, isStopping: false, keepsUndeclared: false };
  indexBuilds.add(build);
  try {
    await Promise.allSettled([previous]);
    if (await AreIndexesConverged(schemaName, plans)) {
      return;
    }
    await RetryWhileLocked(async () => {
      if (build.isStopping) {
        throw INDEX_BUILD_STOPPED;
      }
      const isDone = await RunIndexPhase(build, schemaName, plans);
      build.keepsUndeclared = true;
      return isDone;
    });
  } finally {
    indexBuilds.delete(build);
  }
}

/**
 * Converges a schema's secondary indexes, once `ConvergeTables` has converged its tables.
 *
 * Meant to run in the background: queries never wait for it, and their results never depend on
 * whether an index exists yet. The answer rejects when a build fails, which is also logged, or when
 * a disconnect stops it. A caller may ignore it: whatever the phase left behind is repaired by the
 * next registration.
 *
 * A schema whose indexes {@link ShareReads} shows all built is done there, on no client of its own.
 *
 * Every index is built with `CREATE INDEX CONCURRENTLY`, so writes keep flowing while it builds,
 * and an index a failed build left `INVALID` is dropped and built again. The phase is serialized
 * across processes by a session advisory lock per schema, taken with `pg_try_advisory_lock`: while
 * another process holds it, this phase tries again, then builds what its own definition still
 * lacks. It never waits inside PostgreSQL, because a backend blocked in `pg_advisory_lock` holds a
 * snapshot the holder's `CREATE INDEX CONCURRENTLY` would wait out. The lock is held on a dedicated
 * client with no statement timeout, since a build lasts as long as the table is large; that client
 * is destroyed on failure and its backend cancelled on disconnect, so neither leaves the lock held.
 *
 * The lock cannot tell this process's own phases from another's, so a schema defined again passes
 * the phase of its earlier definition as `previous`, and this one runs after it, whatever its
 * outcome: the phases of one process keep the order of its definitions.
 */
export function BuildIndexes(
  schemaId: string,
  plans: readonly TablePlan[],
  previous?: Promise<void>,
): Promise<void> {
  const schemaName = SchemaName(schemaId);
  const phase = RunQueuedIndexPhase(schemaName, plans, previous).catch(
    (err: unknown) => {
      if (err !== INDEX_BUILD_STOPPED) {
        Logger.Error(
          `Building the indexes of schema '${schemaName}' failed; the next registration retries it`,
          err,
        );
      }
      throw err;
    },
  );
  const forget = () => indexPhases.delete(phase);
  indexPhases.add(phase);
  phase.then(forget, forget);
  return phase;
}

/** Cancels every running index build and waits for each to hand its client back. */
async function StopIndexBuilds(): Promise<void> {
  const running = [...indexBuilds];
  for (const build of running) {
    build.isStopping = true;
  }
  await Promise.allSettled(
    running.map((build) => Query(CANCEL_BACKEND_SQL, [build.pid])),
  );
  await Promise.allSettled(indexPhases);
}

RegisterBeforeDisconnect(StopIndexBuilds);
