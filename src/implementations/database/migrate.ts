import { DatabaseError, type Pool, type PoolClient } from "pg";
import type { SchemaDefinition } from "@antelopejs/interface-database/schema";

import { Logger } from "../../logger";
import { ReadTables } from "./introspect";
import { ShareReads } from "./shared-read";
import { SchemaName, TableName } from "./identifier";
import { REGISTRY_SCHEMA } from "./utils";
import type { SchemaModel } from "./fields";
import { REGISTRY_STATEMENTS } from "./instances";
import { GetOptions, type MigrationMode } from "../../config";
import {
  CHANGE_LOG_STATEMENTS,
  TriggerStatements,
  TriggersInstalledQuery,
} from "./changes";
import { GetPool, Query } from "../../connection";
import { BuildSchemaPlan, CreateSchemaSql, type TablePlan } from "./ddl";
import { type ActualTable, PlanTable } from "./convergence";
import { WakeReaper } from "./reaper";
import {
  InTransaction,
  LockKey,
  RetryWhileLocked,
  RunEach,
  TryTableLocks,
} from "./converge-client";

const DUPLICATE_OBJECT_CODES = new Set(["23505", "42P06", "42P07", "42710"]);
const CONVERGENCE_RETRIES = 2;

const TABLES_LOCK_NAMESPACE = "antelopejs:converge:tables:";
const TABLES_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

/** What converging a schema's tables changes, the existing tables among them, and what it declined. */
interface SchemaChanges {
  alteredTables: string[];
  statements: string[];
  warnings: string[];
}

interface InstalledRow {
  installed: boolean;
}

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

const ABSENT_TABLE: ActualTable = { columns: [], indexes: [] };

const ReadShared = ShareReads(TABLES_LOCK_NAMESPACE);

const warned = new Set<string>();
let registryReady: Promise<void> | undefined;
let registryFor: Pool | undefined;
const triggersReady = new Map<string, Promise<void>>();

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

/** Waits for the schema's tables lock, which the transaction holds until it ends. */
async function LockTables(
  client: PoolClient,
  schemaName: string,
): Promise<void> {
  await client.query(
    TABLES_LOCK_SQL,
    LockKey(TABLES_LOCK_NAMESPACE, schemaName),
  );
}

/**
 * Applies the bootstrap, one process at a time. `CREATE OR REPLACE FUNCTION` rewrites its catalog
 * row even when nothing changed, and PostgreSQL fails a second process that rewrites it meanwhile
 * with `tuple concurrently updated`.
 */
function ApplyBootstrap(messages: readonly string[]): Promise<void> {
  return InTransaction(REGISTRY_SCHEMA, async (client) => {
    await LockTables(client, REGISTRY_SCHEMA);
    await RunEach(client, REGISTRY_SCHEMA, messages);
  });
}

/**
 * Sends the bootstrap as one message. PostgreSQL does not say which statement of a message failed,
 * so after a failure the statements run again one at a time, and only that attempt can fail.
 */
function Bootstrap(): Promise<void> {
  return ApplyBootstrap([BOOTSTRAP_STATEMENTS.join(";\n")]).catch(() =>
    ApplyBootstrap(BOOTSTRAP_STATEMENTS),
  );
}

function EnsureRegistry(): Promise<void> {
  const pool = GetPool();
  if (registryReady && registryFor === pool) {
    return registryReady;
  }
  triggersReady.clear();
  const pending: Promise<void> = RetryOnDuplicateObject(Bootstrap).catch(
    (err: unknown) => {
      if (registryReady === pending) {
        registryReady = undefined;
        registryFor = undefined;
      }
      throw err;
    },
  );
  registryReady = pending;
  registryFor = pool;
  return pending;
}

async function InstallTriggers(
  schemaId: string,
  tableId: string,
): Promise<void> {
  await EnsureRegistry();
  const [installedSql, params] = TriggersInstalledQuery(schemaId, tableId);
  const found = await Query<InstalledRow>(installedSql, params);
  if (found.rows[0].installed) {
    return;
  }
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
 * When the table already holds all three as `TriggerStatements` writes them, it sends no DDL and
 * takes no lock on the table, so a process started next to open writes does not hold them up.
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
  const pending = InstallTriggers(schemaId, tableId)
    .then(WakeReaper)
    .catch((err: unknown) => {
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

function PlanSchema(
  schemaName: string,
  plans: readonly TablePlan[],
  actuals: readonly ActualTable[],
  mode: MigrationMode,
): SchemaChanges {
  const merged: SchemaChanges = {
    alteredTables: [],
    statements: SeedStatements(schemaName),
    warnings: [],
  };
  for (const [position, plan] of plans.entries()) {
    const actual = actuals[position];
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
    await LockTables(client, schemaName);
    if (!isCurrent()) {
      return true;
    }
    const mode = GetOptions().migrations;
    const names = plans.map((plan) => plan.table);
    const actuals = await ReadTables(client, schemaName, names);
    const changes = PlanSchema(schemaName, plans, actuals, mode);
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
 * Whether the read shared by every schema that is starting shows nothing to apply to this one. A
 * definition with no table is never shown converged, since its PostgreSQL schema may be missing.
 */
async function IsConverged(
  schemaName: string,
  plans: readonly TablePlan[],
  isCurrent: () => boolean,
): Promise<boolean> {
  const tables = await ReadShared(schemaName);
  if (!tables || plans.length === 0) {
    return false;
  }
  if (!isCurrent()) {
    return true;
  }
  const actuals = plans.map((plan) => tables.get(plan.table) ?? ABSENT_TABLE);
  const mode = GetOptions().migrations;
  const changes = PlanSchema(schemaName, plans, actuals, mode);
  if (changes.statements.length > SeedStatements(schemaName).length) {
    return false;
  }
  WarnOnce(changes.warnings);
  return true;
}

/**
 * Brings a registered schema's PostgreSQL schema, tables and columns in line with its definition,
 * and answers the table plans `BuildIndexes` converges the secondary indexes from.
 *
 * The desired plan is a pure function of the definition, so it is built once up front and the
 * retried region is introspect, diff and apply — only the catalog state can go stale between
 * attempts.
 *
 * A schema that {@link ShareReads} shows converged is done there, without a transaction of its own.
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
  if (await IsConverged(schemaName, plans, isCurrent)) {
    return plans;
  }
  await RetryWhileLocked(() =>
    RetryOnDuplicateObject(() =>
      ConvergeTablesLocked(schemaName, plans, isCurrent),
    ),
  );
  return plans;
}
