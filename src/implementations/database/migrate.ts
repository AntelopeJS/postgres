import { DatabaseError, type Pool, type PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import type { SchemaDefinition } from "@antelopejs/interface-database/schema";

import { Logger } from "../../logger";
import { ReadTable } from "./introspect";
import { QualifiedName, SchemaName, TableName } from "./identifier";
import { REGISTRY_SCHEMA } from "./utils";
import type { SchemaModel } from "./fields";
import { REGISTRY_STATEMENTS } from "./instances";
import { GetOptions, type MigrationMode } from "../../config";
import { CHANGE_LOG_STATEMENTS, TriggerStatements } from "./changes";
import {
  AcquireClient,
  GetPool,
  Query,
  RegisterBeforeDisconnect,
} from "../../connection";
import { BuildSchemaPlan, CreateSchemaSql, type TablePlan } from "./ddl";
import { PlanIndexStatements, PlanTable } from "./convergence";

const DUPLICATE_OBJECT_CODES = new Set(["23505", "42P06", "42P07", "42710"]);
const CONVERGENCE_RETRIES = 2;

const BEGIN = "BEGIN";
const COMMIT = "COMMIT";
const ROLLBACK = "ROLLBACK";
const UNLIMITED_STATEMENT_TIMEOUT = "SET LOCAL statement_timeout = 0";
const TRANSACTION_PROLOGUE = [BEGIN, UNLIMITED_STATEMENT_TIMEOUT];

const TABLES_LOCK_NAMESPACE = "antelopejs:converge:tables:";
const INDEXES_LOCK_NAMESPACE = "antelopejs:converge:indexes:";
const TABLE_LOCK_NAMESPACE = "antelopejs:converge:table:";
const TABLES_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const TRY_INDEXES_LOCK_SQL =
  "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked";
const TRY_TABLE_LOCKS_SQL =
  "SELECT bool_and(pg_try_advisory_xact_lock(hashtextextended(key, 0))) AS locked FROM unnest($1::text[]) AS key";
const TABLE_LOCK_SQL = "SELECT pg_advisory_lock(hashtextextended($1, 0))";
const UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtextextended($1, 0))";
const CANCEL_BACKEND_SQL = "SELECT pg_cancel_backend($1)";
const BACKEND_PID_SQL = "SELECT pg_backend_pid() AS pid";
const UNLIMITED_SESSION_STATEMENT_TIMEOUT = "SET statement_timeout = 0";
const RESTORE_SESSION_STATEMENT_TIMEOUT = "RESET statement_timeout";

/** The pause before a lock held for an index build is tried again; it doubles up to the longest. */
const FIRST_PAUSE_MS = 10;
const LONGEST_PAUSE_MS = 500;

interface LockRow {
  locked: boolean;
}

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

/** What converging a schema's tables changes, the existing tables among them, and what it declined. */
interface SchemaChanges {
  alteredTables: string[];
  statements: string[];
  warnings: string[];
}

/** The index statements a table needs. */
interface TableIndexing {
  readonly table: string;
  readonly statements: readonly string[];
}

const INDEX_BUILD_STOPPED = new Error(
  "PostgreSQL index build stopped: the adapter is disconnecting",
);

const ABORTED_TRANSACTION = new Error(
  "PostgreSQL client discarded: its migration transaction could not be rolled back",
);

/**
 * Everything `__antelope` holds, applied as one transaction the first time a pool needs any of it.
 * The registry and the change log share one memoized bootstrap rather than each carrying its own.
 */
const BOOTSTRAP_STATEMENTS: readonly string[] = [
  ...REGISTRY_STATEMENTS,
  ...CHANGE_LOG_STATEMENTS,
];

/** Joins a schema and a table into one memo key, taking a character neither caller-supplied half can hold. */
const MEMO_SEPARATOR = "\u0000";

const NOTHING_TO_CONVERGE = 0;

const warned = new Set<string>();
let registryReady: Promise<void> | undefined;
let registryFor: Pool | undefined;
const triggersReady = new Map<string, Promise<void>>();
const indexBuilds = new Set<IndexBuild>();
const indexPhases = new Set<Promise<void>>();

function IsDuplicateObject(err: Error): boolean {
  if (err instanceof DatabaseError) {
    return err.code !== undefined && DUPLICATE_OBJECT_CODES.has(err.code);
  }
  return err.cause instanceof Error && IsDuplicateObject(err.cause);
}

/**
 * Runs a convergence again when the catalog beat it to an object it creates, with no backoff.
 * `23505` is in the set, so the region admits DML only where a replay cannot swallow a violation.
 */
async function RetryOnDuplicateObject<T>(work: () => Promise<T>): Promise<T> {
  for (let remaining = CONVERGENCE_RETRIES; remaining > 0; remaining--) {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof Error && IsDuplicateObject(err))) {
        throw err;
      }
    }
  }
  return work();
}

function Describe(cause: unknown): string {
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
async function RunEach(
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
async function InTransaction<T>(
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

async function Apply(
  schemaName: string,
  statements: readonly string[],
): Promise<void> {
  if (statements.length === 0) {
    return;
  }
  await InTransaction(schemaName, (client) =>
    RunEach(client, schemaName, statements),
  );
}

function EnsureRegistry(): Promise<void> {
  const pool = GetPool();
  if (registryReady && registryFor === pool) {
    return registryReady;
  }
  triggersReady.clear();
  const pending: Promise<void> = RetryOnDuplicateObject(() =>
    Apply(REGISTRY_SCHEMA, BOOTSTRAP_STATEMENTS),
  ).catch((err: unknown) => {
    if (registryReady === pending) {
      registryReady = undefined;
      registryFor = undefined;
    }
    throw err;
  });
  registryReady = pending;
  registryFor = pool;
  return pending;
}

function LockKey(namespace: string, name: string): string[] {
  return [`${namespace}${name}`];
}

function TableLockKey(schemaName: string, table: string): string[] {
  return LockKey(TABLE_LOCK_NAMESPACE, QualifiedName(schemaName, table));
}

/**
 * Takes the lock an index phase holds on each table it is building on, or answers false at once.
 *
 * No DDL may meet a running index build of the same table. It would wait for the build holding a
 * snapshot, the build ends by waiting for every older snapshot, and PostgreSQL kills one of the
 * two; until then the waiting DDL also holds back every read and write queued behind it.
 */
async function TryTableLocks(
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
async function RetryWhileLocked(work: () => Promise<boolean>): Promise<void> {
  let pause = FIRST_PAUSE_MS;
  while (!(await work())) {
    await delay(pause);
    pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
  }
}

async function InstallTriggers(
  schemaId: string,
  tableId: string,
): Promise<void> {
  await EnsureRegistry();
  const schemaName = SchemaName(schemaId);
  const statements = TriggerStatements(schemaId, tableId);
  await RetryWhileLocked(() =>
    InTransaction(schemaName, async (client) => {
      if (!(await TryTableLocks(client, schemaName, [TableName(tableId)]))) {
        return false;
      }
      await RunEach(client, schemaName, statements);
      return true;
    }),
  );
}

/**
 * Puts the change-log triggers on a table, once per process however many feeds ask for them.
 *
 * Installed the first time something watches a table rather than at convergence, because a trigger
 * installed at convergence taxes every write to every table forever whether or not anything ever
 * reads the log. They are never removed again: with two processes sharing a database, the one that
 * sees no local feed cannot know the other has one, so an unwatched-for-too-long drop would make
 * the other process's feed go deaf with no error on either side. Doing it safely needs a watcher
 * registry with heartbeats, which is its own piece of work — until then the cost of a table that
 * was watched once is one log row per write.
 *
 * Safe against a concurrent installer in **another** process without the bootstrap's
 * duplicate-object retry: `CREATE OR REPLACE TRIGGER` takes `ShareRowExclusiveLock`, so two
 * installers serialize and the loser's statement is a no-op rather than a `42710`. A trigger is one
 * object where a convergence is a whole plan, which is what makes the cheaper guard sufficient.
 *
 * **A failed install is not remembered.** The memo holds the promise, so a rejection removes its
 * own entry and the next feed on that table tries again — a table memoized as installed after a
 * failure would log nothing for the lifetime of the process, and its feeds would sit silent on a
 * table being written to.
 */
export function EnsureTriggers(
  schemaId: string,
  tableId: string,
): Promise<void> {
  const key = `${schemaId}${MEMO_SEPARATOR}${tableId}`;
  const known = triggersReady.get(key);
  if (known) {
    return known;
  }
  const pending = InstallTriggers(schemaId, tableId).catch((err: unknown) => {
    if (triggersReady.get(key) === pending) {
      triggersReady.delete(key);
    }
    throw err;
  });
  triggersReady.set(key, pending);
  return pending;
}

function WarnOnce(warnings: readonly string[]): void {
  for (const warning of warnings) {
    if (warned.has(warning)) {
      continue;
    }
    warned.add(warning);
    Logger.Warn(warning);
  }
}

/** What a plan holds before any table is read: the baseline a convergence is measured against. */
function SeedStatements(schemaName: string): string[] {
  return [CreateSchemaSql(schemaName)];
}

async function PlanSchema(
  client: PoolClient,
  schemaName: string,
  plans: readonly TablePlan[],
  mode: MigrationMode,
): Promise<SchemaChanges> {
  const merged: SchemaChanges = {
    alteredTables: [],
    statements: SeedStatements(schemaName),
    warnings: [],
  };
  for (const plan of plans) {
    const actual = await ReadTable(client, schemaName, plan.table);
    const table = PlanTable(schemaName, plan, actual, mode);
    if (actual.columns.length > 0 && table.statements.length > 0) {
      merged.alteredTables.push(plan.table);
    }
    merged.statements.push(...table.statements);
    merged.warnings.push(...table.warnings);
  }
  return merged;
}

/**
 * Announces a convergence that changed something, counting only the DDL beyond the plan's own seed.
 * The seed is measured rather than assumed, so a second baseline statement cannot make every
 * steady-state registration announce itself.
 */
function ReportConvergence(schemaName: string, changed: number): void {
  if (changed <= NOTHING_TO_CONVERGE) {
    return;
  }
  Logger.Info(`converged schema '${schemaName}' in ${changed} statements`);
}

function ReportIndexBuilds(schemaName: string, applied: number): void {
  if (applied <= NOTHING_TO_CONVERGE) {
    return;
  }
  Logger.Info(
    `converged the indexes of schema '${schemaName}' in ${applied} statements`,
  );
}

/**
 * Plans and applies the schema, its tables and columns, holding the schema's tables lock. Answers
 * false, having changed nothing, when an index is being built on a table it has to alter.
 */
function ConvergeTablesLocked(
  schemaName: string,
  plans: readonly TablePlan[],
  isCurrent: () => boolean,
): Promise<boolean> {
  const baseline = SeedStatements(schemaName).length;
  return InTransaction(schemaName, async (client) => {
    await client.query(
      TABLES_LOCK_SQL,
      LockKey(TABLES_LOCK_NAMESPACE, schemaName),
    );
    if (!isCurrent()) {
      return true;
    }
    const mode = GetOptions().migrations;
    const changes = await PlanSchema(client, schemaName, plans, mode);
    if (!(await TryTableLocks(client, schemaName, changes.alteredTables))) {
      return false;
    }
    await RunEach(client, schemaName, changes.statements);
    ReportConvergence(schemaName, changes.statements.length - baseline);
    WarnOnce(changes.warnings);
    return true;
  });
}

/**
 * Brings a registered schema's PostgreSQL schema, tables and columns in line with its definition,
 * and answers the table plans {@link BuildIndexes} converges the secondary indexes from.
 *
 * The desired plan is a pure function of the definition, so it is built once up front and the
 * retried region is introspect, diff and apply — only the catalog state can go stale between
 * attempts.
 *
 * Processes converging the same schema take turns through a transaction-scoped advisory lock per
 * schema, awaited with `pg_advisory_xact_lock`, and the one that goes second re-reads the catalog
 * and finds nothing left to do. Blocking on it is safe because its holder neither builds an index
 * concurrently nor waits for one, and the lock ends with the transaction, so a process that dies
 * mid-way releases it.
 *
 * A duplicate-object failure means something outside that lock — a process on an older version of
 * this adapter — created an object between the introspection and the DDL, which makes the diff
 * stale rather than the statements retryable, so the whole convergence is what gets attempted
 * again.
 *
 * Definitions of one schema sent close together reach the lock in any order. `isCurrent` is asked
 * once the lock is held, and a definition replaced by then applies nothing: under `destructive` it
 * would drop the columns its replacement has just added.
 *
 * A definition that alters a table waits for the index being built on it, see
 * {@link TryTableLocks}; one that only creates tables does not.
 */
export async function ConvergeTables(
  schemaId: string,
  schema: SchemaDefinition,
  model: SchemaModel,
  isCurrent: () => boolean = () => true,
): Promise<TablePlan[]> {
  const schemaName = SchemaName(schemaId);
  const plans = BuildSchemaPlan(schema, model);
  await EnsureRegistry();
  await RetryWhileLocked(() =>
    RetryOnDuplicateObject(() =>
      ConvergeTablesLocked(schemaName, plans, isCurrent),
    ),
  );
  return plans;
}

async function PlanIndexPhase(
  client: PoolClient,
  schemaName: string,
  plans: readonly TablePlan[],
  keepsUndeclared: boolean,
): Promise<TableIndexing[]> {
  const tables: TableIndexing[] = [];
  for (const plan of plans) {
    const actual = await ReadTable(client, schemaName, plan.table);
    const statements = PlanIndexStatements(
      schemaName,
      plan,
      actual,
      keepsUndeclared,
    );
    if (statements.length > 0) {
      tables.push({ table: plan.table, statements });
    }
  }
  return tables;
}

/**
 * Runs a table's index statements one by one, holding the lock that keeps the table from being
 * altered meanwhile, and stopping between two when shutdown asked it to. Waiting for that lock is
 * safe: whatever else holds it is DDL that took {@link TryTableLocks}, which waits for no build.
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
 * session lock with it. A build shutdown stopped settles quietly, and is repaired by the next one.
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
    if (build.isStopping) {
      return true;
    }
    throw err;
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
    await previous;
    await RetryWhileLocked(async () => {
      if (build.isStopping) {
        return true;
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
 * Converges a schema's secondary indexes, once {@link ConvergeTables} has converged its tables.
 *
 * Meant to run in the background: queries never wait for it, and their results never depend on
 * whether an index exists yet. The answer never rejects — a failure is logged, and whatever it left
 * behind is repaired by the next registration.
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
      Logger.Error(
        `Building the indexes of schema '${schemaName}' failed; the next registration retries it`,
        err,
      );
    },
  );
  indexPhases.add(phase);
  void phase.finally(() => indexPhases.delete(phase));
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
