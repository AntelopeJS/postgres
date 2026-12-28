import { QuoteIdentifier, QuoteLiteral } from "./sql";
import { QualifiedName, SchemaName, TableName } from "./identifier";
import {
  CHANGE_LOG_TABLE,
  CHANGE_REAPED_TABLE,
  ID_COLUMN,
  INSTANCE_COLUMN,
  REGISTRY_SCHEMA,
} from "./utils";

/**
 * What happened to a row, as the log stores it.
 *
 * The three spellings are the interface's own `Changes<T>.changeType` values, so the reader hands
 * this column straight to a caller rather than mapping it. An update is `modified` whether or not
 * it crossed a filter boundary: the log records what happened to the *row*, and a feed's predicate
 * is applied to both sides of the event long after this, so membership is not a thing this can say.
 */
export type ChangeOperation = "added" | "modified" | "removed";

/**
 * The stage that opens a feed, named once for the three places that must agree about it.
 *
 * `query.ts` dispatches an iteration on it, `feeds.ts` locates the target behind it, and
 * `pipeline.ts` refuses it — because a `changes` that reaches the *fold* is one that is not last,
 * or one being awaited rather than iterated, and neither is a feed this backend can answer.
 */
export const CHANGES_STAGE = "changes";

const ADDED: ChangeOperation = "added";
const MODIFIED: ChangeOperation = "modified";
const REMOVED: ChangeOperation = "removed";

export const LOG = QualifiedName(REGISTRY_SCHEMA, CHANGE_LOG_TABLE);
export const REAPED = QualifiedName(REGISTRY_SCHEMA, CHANGE_REAPED_TABLE);

export const SEQ_COLUMN = QuoteIdentifier("seq");
export const TXID_COLUMN = QuoteIdentifier("txid");
export const CREATED_COLUMN = QuoteIdentifier("created_at");
export const SCHEMA_COLUMN = QuoteIdentifier("schema_id");
export const TABLE_COLUMN = QuoteIdentifier("table_id");
export const LOG_INSTANCE_COLUMN = QuoteIdentifier("instance");
export const OP_COLUMN = QuoteIdentifier("op");
export const OLD_ROW_COLUMN = QuoteIdentifier("old_row");
export const NEW_ROW_COLUMN = QuoteIdentifier("new_row");

export const SINGLETON_COLUMN = QuoteIdentifier("singleton");
export const HIGH_WATER_COLUMN = QuoteIdentifier("high_water");
export const EPOCH_COLUMN = QuoteIdentifier("postmaster_started_at");

/**
 * The channel every logged change is announced on, with the physical `schema.table` as the payload.
 *
 * One channel rather than one per table, and the feeds filter on the payload in JS: `pg_notify`
 * collapses duplicate `(channel, payload)` pairs within a transaction — measured — so a bulk write
 * wakes a reader once, and a hashed per-table channel name would have to fit 63 bytes for no gain
 * this adapter can currently measure.
 *
 * It is declared here rather than with the listener that will consume it because the trigger bodies
 * below are what write to it, and a listener that subscribed to a different string would go silent
 * with nothing failing.
 */
export const CHANGE_CHANNEL = "antelopejs_changes";

const FEED_INDEX = "changes_feed";

const ADDED_FUNCTION = "changes_added";
const MODIFIED_FUNCTION = "changes_modified";
const REMOVED_FUNCTION = "changes_removed";

const OLD_TABLE = "old_table";
const NEW_TABLE = "new_table";
const OLD_TABLE_ALIAS = QuoteIdentifier(OLD_TABLE);
const NEW_TABLE_ALIAS = QuoteIdentifier(NEW_TABLE);

const TRIGGER_PREFIX = "antelopejs_changes_";

const OLD_ROW = "o";
const NEW_ROW = "n";

/**
 * The whole transition-table row as jsonb, written `alias.*` rather than as a bare alias.
 * A bare `to_jsonb(n)` resolves `n` as a column first, so a field named `n` would log its scalar.
 */
function WholeRow(alias: string): string {
  return `to_jsonb(${alias}.*)`;
}

const SCHEMA_VARIABLE = "TG_TABLE_SCHEMA";
const TABLE_VARIABLE = "TG_TABLE_NAME";

const ID = QuoteIdentifier(ID_COLUMN);
const INSTANCE = QuoteIdentifier(INSTANCE_COLUMN);

const NOTIFY = `PERFORM pg_notify(${QuoteLiteral(CHANGE_CHANNEL)}, ${SCHEMA_VARIABLE} || '.' || ${TABLE_VARIABLE});`;

function Qualified(functionName: string): string {
  return QualifiedName(REGISTRY_SCHEMA, functionName);
}

/**
 * One trigger function: log what the transition tables hold, announce it, stop. It runs in the
 * session of whoever writes the table, so it sets the `search_path` its body is read under.
 *
 * That session keeps the plan of its first write, so an update of one row would have every later one
 * pair its rows by a nested loop, whose cost grows with the square of their number. The other joins
 * are as fast for one row, so the function plans no nested loop.
 */
function TriggerFunction(functionName: string, insert: string): string {
  return `CREATE OR REPLACE FUNCTION ${Qualified(functionName)}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET enable_nestloop = off AS $fn$
BEGIN
${insert}
${NOTIFY}
RETURN NULL;
END
$fn$`;
}

function LogInsert(columns: readonly string[], select: string): string {
  return `INSERT INTO ${LOG} (${[SCHEMA_COLUMN, TABLE_COLUMN, LOG_INSTANCE_COLUMN, OP_COLUMN, ...columns].join(", ")})
SELECT ${SCHEMA_VARIABLE}, ${TABLE_VARIABLE}, ${select};`;
}

const ADDED_BODY = LogInsert(
  [NEW_ROW_COLUMN],
  `${NEW_ROW}.${INSTANCE}, ${QuoteLiteral(ADDED)}, ${WholeRow(NEW_ROW)} FROM ${NEW_TABLE_ALIAS} ${NEW_ROW}`,
);

/**
 * Pairs `OLD TABLE` and `NEW TABLE` on `(_instance, _id)`, which is a key only because the
 * primary key is immutable — letting either be reassigned would mispair the two sets silently.
 */
const MODIFIED_BODY = LogInsert(
  [OLD_ROW_COLUMN, NEW_ROW_COLUMN],
  `${NEW_ROW}.${INSTANCE}, ${QuoteLiteral(MODIFIED)}, ${WholeRow(OLD_ROW)}, ${WholeRow(NEW_ROW)}
FROM ${NEW_TABLE_ALIAS} ${NEW_ROW}
JOIN ${OLD_TABLE_ALIAS} ${OLD_ROW} ON ${OLD_ROW}.${INSTANCE} = ${NEW_ROW}.${INSTANCE} AND ${OLD_ROW}.${ID} = ${NEW_ROW}.${ID}`,
);

const REMOVED_BODY = LogInsert(
  [OLD_ROW_COLUMN],
  `${OLD_ROW}.${INSTANCE}, ${QuoteLiteral(REMOVED)}, ${WholeRow(OLD_ROW)} FROM ${OLD_TABLE_ALIAS} ${OLD_ROW}`,
);

/** The names of the trigger functions in the registry schema that every change trigger executes. */
export const TRIGGER_FUNCTIONS: readonly string[] = [
  ADDED_FUNCTION,
  MODIFIED_FUNCTION,
  REMOVED_FUNCTION,
];

/**
 * The log, the reaper's high-water row, and the three trigger functions that fill the first.
 *
 * Applied by the migrator's bootstrap beside `instances.ts:REGISTRY_STATEMENTS`, and by nothing
 * else; the shape lives here because every read and write of these rows does. It carries no DML, so
 * the bootstrap's duplicate-object retry region holds nothing whose replay could swallow a genuine
 * violation — the reaper seeds its own row on its first pass instead.
 *
 * **`changes` is `UNLOGGED` and `changes_reaped` deliberately is not.** No feed replays events from
 * before it opened, so the WAL write on every logged change buys nothing — but the sequence behind
 * an `UNLOGGED` `bigserial` is *itself* unlogged (`relpersistence = 'u'`, measured), so an unclean
 * shutdown empties the log **and restarts `seq` at 1**. A permanent high-water row is what makes
 * that observable: without it a reader holding a watermark of 5000 asks for `seq > 5000` against a
 * log counting from 1 and goes silent with nothing to see. Nothing about reading `UNLOGGED` in a
 * DDL file suggests this, which is why it is written where the keyword is.
 *
 * The rows are **physical** — `to_jsonb` of the row as stored, `_extra` unmerged and `_instance`
 * present, under column names `PgIdentifier` may have truncated. That keeps one function body
 * serving every table, keeps a row logged before an `ADD COLUMN` readable after it, and lets the
 * reader assemble the document with the read path's own machinery. Anything reading these rows must
 * resolve fields through `FieldSpec.column` and never through the logical key.
 */
export const CHANGE_LOG_STATEMENTS: readonly string[] = [
  `CREATE UNLOGGED TABLE IF NOT EXISTS ${LOG} (
     ${SEQ_COLUMN} bigserial PRIMARY KEY,
     ${TXID_COLUMN} xid8 NOT NULL DEFAULT pg_current_xact_id(),
     ${CREATED_COLUMN} timestamptz NOT NULL DEFAULT now(),
     ${SCHEMA_COLUMN} text NOT NULL,
     ${TABLE_COLUMN} text NOT NULL,
     ${LOG_INSTANCE_COLUMN} text NOT NULL,
     ${OP_COLUMN} text NOT NULL,
     ${OLD_ROW_COLUMN} jsonb,
     ${NEW_ROW_COLUMN} jsonb
   )`,
  `CREATE INDEX IF NOT EXISTS ${QuoteIdentifier(FEED_INDEX)} ON ${LOG} (${SCHEMA_COLUMN}, ${TABLE_COLUMN}, ${SEQ_COLUMN})`,
  `CREATE TABLE IF NOT EXISTS ${REAPED} (
     ${SINGLETON_COLUMN} boolean PRIMARY KEY DEFAULT true CHECK (${SINGLETON_COLUMN}),
     ${HIGH_WATER_COLUMN} bigint NOT NULL,
     ${EPOCH_COLUMN} timestamptz NOT NULL
   )`,
  TriggerFunction(ADDED_FUNCTION, ADDED_BODY),
  TriggerFunction(MODIFIED_FUNCTION, MODIFIED_BODY),
  TriggerFunction(REMOVED_FUNCTION, REMOVED_BODY),
];

interface ChangeTrigger {
  operation: string;
  type: number;
  oldTable: string | null;
  newTable: string | null;
  functionName: string;
}

/** `pg_trigger.tgtype` of an `AFTER ... FOR EACH STATEMENT` trigger, as PostgreSQL's `trigger.h` encodes it. */
const AFTER_STATEMENT_INSERT = 4;
const AFTER_STATEMENT_DELETE = 8;
const AFTER_STATEMENT_UPDATE = 16;

/** The one description both `TriggerStatements` and `TriggersInstalledQuery` are built from. */
const CHANGE_TRIGGERS: readonly ChangeTrigger[] = [
  {
    operation: "INSERT",
    type: AFTER_STATEMENT_INSERT,
    oldTable: null,
    newTable: NEW_TABLE,
    functionName: ADDED_FUNCTION,
  },
  {
    operation: "UPDATE",
    type: AFTER_STATEMENT_UPDATE,
    oldTable: OLD_TABLE,
    newTable: NEW_TABLE,
    functionName: MODIFIED_FUNCTION,
  },
  {
    operation: "DELETE",
    type: AFTER_STATEMENT_DELETE,
    oldTable: OLD_TABLE,
    newTable: null,
    functionName: REMOVED_FUNCTION,
  },
];

function TriggerName(trigger: ChangeTrigger): string {
  return `${TRIGGER_PREFIX}${trigger.operation.toLowerCase()}`;
}

function TriggerSql(target: string, trigger: ChangeTrigger): string {
  const referencing = [
    trigger.oldTable && `OLD TABLE AS ${QuoteIdentifier(trigger.oldTable)}`,
    trigger.newTable && `NEW TABLE AS ${QuoteIdentifier(trigger.newTable)}`,
  ].filter(Boolean);
  return `CREATE OR REPLACE TRIGGER ${QuoteIdentifier(TriggerName(trigger))} AFTER ${trigger.operation} ON ${target}
REFERENCING ${referencing.join(" ")}
FOR EACH STATEMENT EXECUTE FUNCTION ${Qualified(trigger.functionName)}()`;
}

function TriggerTarget(schemaId: string, tableId: string): string {
  return QualifiedName(SchemaName(schemaId), TableName(tableId));
}

/**
 * The three statement-level triggers that put a table's writes in the log.
 *
 * `FOR EACH STATEMENT` with transition tables rather than `FOR EACH ROW`: a 10,000-row write is one
 * trigger invocation and one insert rather than 10,000 of each, and the transition table was
 * measured to carry every row of a multi-row statement.
 *
 * `CREATE OR REPLACE TRIGGER`, so two installers serialize rather than fail with `42710`. It takes
 * `ShareRowExclusiveLock` — measured — which waits for every open write to the table and holds back
 * every write behind it, even when the trigger already exists. That is why the installer first runs
 * `TriggersInstalledQuery` and sends these only when it finds a trigger missing or changed.
 *
 * Pure text: whether these have been applied is the caller's question, not this module's.
 */
export function TriggerStatements(
  schemaId: string,
  tableId: string,
): readonly string[] {
  const target = TriggerTarget(schemaId, tableId);
  return CHANGE_TRIGGERS.map((trigger) => TriggerSql(target, trigger));
}

/**
 * A query answering one row whose `installed` is true when the table holds every trigger
 * `TriggerStatements` creates, exactly as it creates it: same function, events, timing, transition
 * table names, no `WHEN`, no arguments, no column list, enabled in origin mode. A trigger that
 * differs in any of these could log nothing, so any difference answers false and the caller
 * installs again.
 *
 * It reads only the catalogs. It locks neither the table nor anything a write to it needs.
 */
export function TriggersInstalledQuery(
  schemaId: string,
  tableId: string,
): [string, unknown[]] {
  const expected = CHANGE_TRIGGERS.map((trigger) => ({
    name: TriggerName(trigger),
    schema: REGISTRY_SCHEMA,
    function: trigger.functionName,
    type: trigger.type,
    old: trigger.oldTable,
    new: trigger.newTable,
  }));
  return [
    `SELECT count(*) = jsonb_array_length($2::jsonb) AS "installed"
FROM jsonb_to_recordset($2::jsonb) AS e("name" name, "schema" name, "function" name, "type" int2, "old" name, "new" name)
JOIN pg_trigger t ON t.tgrelid = to_regclass($1) AND t.tgname = e."name" AND t.tgtype = e."type"
  AND t.tgoldtable IS NOT DISTINCT FROM e."old" AND t.tgnewtable IS NOT DISTINCT FROM e."new"
  AND t.tgenabled = 'O' AND NOT t.tgisinternal AND t.tgqual IS NULL AND t.tgnargs = 0
  AND cardinality(t.tgattr::int2[]) = 0
JOIN pg_proc p ON p.oid = t.tgfoid AND p.proname = e."function"
JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = e."schema"`,
    [TriggerTarget(schemaId, tableId), JSON.stringify(expected)],
  ];
}
