import { CROSS_INSTANCE } from "@antelopejs/interface-database/schema";

import {
  type FencedFeed,
  Horizon,
  type LogHorizon,
  ReadParams,
  UnreadSql,
} from "./feed-fence";
import {
  type FeedForm,
  type FeedPlan,
  SIDE_MATCHED,
  SIDE_VALUE,
} from "./feed-pipeline";
import {
  type ChangeOperation,
  EPOCH_COLUMN,
  HIGH_WATER_COLUMN,
  LOG,
  LOG_INSTANCE_COLUMN,
  NEW_ROW_COLUMN,
  OLD_ROW_COLUMN,
  OP_COLUMN,
  REAPED,
  SCHEMA_COLUMN,
  SEQ_COLUMN,
  TABLE_COLUMN,
} from "./changes";
import type { RowValue } from "./result";
import { QuoteIdentifier } from "./sql";

/** One event as a poll answered it, each side as its {@link FeedForm} has it. */
export interface LoggedEvent {
  op: ChangeOperation;
  old: RowValue;
  new: RowValue;
}

/** The one row a poll answers. */
export interface PollRow {
  epoch: Date;
  high_water: string | null;
  scanned_to: string | null;
  scanned_count: number;
  events: LoggedEvent[];
  horizon: LogHorizon;
}

/** What a feed watches: the physical names the trigger wrote, and the instance it is scoped to. */
export interface FeedTarget {
  readonly schemaId: string;
  readonly tableId: string;
  readonly schemaName: string;
  readonly tableName: string;
  readonly instance: unknown;
}

/** What a poll reads from: the table, the compiled stages, and how far the feed has read. */
interface PolledFeed extends FencedFeed {
  readonly target: FeedTarget;
  readonly plan: FeedPlan;
}

/** The rows of one batch, which the laterals and the presence guard both address. */
const EVENT_CTE = QuoteIdentifier("candidate");
const EVENT = QuoteIdentifier("ev");

const INSTANCE_PARAM = 3;

const EPOCH_AND_HIGH_WATER = `pg_postmaster_start_time() AS "epoch",
  (SELECT ${HIGH_WATER_COLUMN} FROM ${REAPED}
    WHERE ${EPOCH_COLUMN} = pg_postmaster_start_time()) AS "high_water"`;

/** The logged rows of one event, which a feed's stages compile over. */
export const OLD_ROW = `${EVENT}.${OLD_ROW_COLUMN}`;
export const NEW_ROW = `${EVENT}.${NEW_ROW_COLUMN}`;

/**
 * Blanks a side whose row is not there at all — an insert has no old row and a delete no new one.
 * It lives here rather than in the lateral, whose alias a wrapping stage moves out of scope.
 */
function Present(column: string, value: string): string {
  return `(CASE WHEN ${EVENT}.${column} IS NOT NULL THEN ${value} END)`;
}

/**
 * The log read, the lag check and the restart check, in one round trip.
 * `LIMIT` bounds rows *scanned*, and the high-water is epoch-scoped. Two events of one row keep their
 * order: a snapshot that sees the later writer also sees the earlier one, whose lock it waited for.
 */
export function PollSql(
  { plan, target, read }: PolledFeed,
  form: FeedForm,
  limit: number,
  fencing: boolean,
): string {
  const first = plan.params.length;
  const instanced = target.instance !== CROSS_INSTANCE;
  const scope = instanced
    ? ` AND ${LOG}.${LOG_INSTANCE_COLUMN} = $${first + INSTANCE_PARAM}`
    : "";
  const watermark = first + (instanced ? 4 : 3);
  return `WITH ${EVENT_CTE} AS (
  SELECT ${LOG}.${SEQ_COLUMN} AS ${SEQ_COLUMN},
         ${LOG}.${OP_COLUMN} AS ${OP_COLUMN},
         ${LOG}.${OLD_ROW_COLUMN} AS ${OLD_ROW_COLUMN},
         ${LOG}.${NEW_ROW_COLUMN} AS ${NEW_ROW_COLUMN}
    FROM ${LOG}
   WHERE ${LOG}.${SCHEMA_COLUMN} = $${first + 1} AND ${LOG}.${TABLE_COLUMN} = $${first + 2}${scope}
     AND ${LOG}.${SEQ_COLUMN} > $${watermark}::bigint
     AND ${UnreadSql(read, watermark + 1)}
   ORDER BY ${LOG}.${SEQ_COLUMN}
   LIMIT ${limit}
),
"scanned" AS (
  SELECT ${EVENT}.${SEQ_COLUMN} AS ${SEQ_COLUMN},
         ${EVENT}.${OP_COLUMN} AS ${OP_COLUMN},
         ${Present(OLD_ROW_COLUMN, `"o".${SIDE_VALUE}`)} AS "old",
         ${Present(NEW_ROW_COLUMN, `"n".${SIDE_VALUE}`)} AS "new",
         ${Present(OLD_ROW_COLUMN, `"o".${SIDE_MATCHED}`)} AS "old_matched",
         ${Present(NEW_ROW_COLUMN, `"n".${SIDE_MATCHED}`)} AS "new_matched"
    FROM ${EVENT_CTE} AS ${EVENT}
    LEFT JOIN LATERAL (${form.oldSide}) AS "o" ON true
    LEFT JOIN LATERAL (${form.newSide}) AS "n" ON true
)
SELECT
  ${EPOCH_AND_HIGH_WATER},
  (SELECT max(${SEQ_COLUMN})::text FROM "scanned") AS "scanned_to",
  (SELECT count(*)::int FROM "scanned") AS "scanned_count",
  COALESCE((SELECT json_agg(json_build_object(
      'op', "x".${OP_COLUMN}, 'old', "x"."old", 'new', "x"."new")
      ORDER BY "x".${SEQ_COLUMN})
    FROM "scanned" "x"
   WHERE "x"."old_matched" OR "x"."new_matched"), '[]'::json) AS "events",
  ${Horizon(fencing)} AS "horizon"`;
}

/** The read that opens a feed: what it starts from, and where the log stands. */
export const OPEN_SQL = `SELECT
  ${EPOCH_AND_HIGH_WATER},
  (SELECT max(${SEQ_COLUMN})::text FROM ${LOG}) AS "scanned_to",
  ${Horizon(false)} AS "horizon"`;

/** The parameters of {@link PollSql}, which follow the ones of its plan. */
export function PollParams({ target, watermark, read }: PolledFeed): unknown[] {
  const scope = target.instance === CROSS_INSTANCE ? [] : [target.instance];
  return [
    target.schemaName,
    target.tableName,
    ...scope,
    watermark.toString(),
    ...ReadParams(read),
  ];
}
