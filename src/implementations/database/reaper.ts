import { Logger } from "../../logger";
import { GetOptions, LONGEST_TIMER_MS } from "../../config";
import type { ResultRow } from "./query";
import { CHANGE_LOG_TABLE, REGISTRY_SCHEMA } from "./utils";
import { AcquireClient, RegisterBeforeDisconnect } from "../../connection";
import {
  CREATED_COLUMN,
  EPOCH_COLUMN,
  HIGH_WATER_COLUMN,
  LOG,
  REAPED,
  SEQ_COLUMN,
  SINGLETON_COLUMN,
  TRIGGER_FUNCTIONS,
} from "./changes";

/**
 * The advisory lock every reaping process contends for, a literal so `pg_locks` greps back here.
 * It counts within a session, so a pass takes it once, gives it back once, and never waits.
 */
const REAP_LOCK_KEY = "7623941058273641";

/** How many passes a retention window gets, so the log holds at most about one and a half of them. */
const PASSES_PER_WINDOW = 2;

/** A retention short enough to divide below this is still worth one pass per timer tick. */
const SHORTEST_INTERVAL_MS = 1;

/** How long the passes stop once no table carries a change trigger and the log is empty. */
const REST_MS = 3_600_000;

const RETENTION_PARAM = "$1";
const LOCK_PARAM = "$1";
const REGCLASS_PARAM = "$1";
const SCHEMA_PARAM = "$2";
const FUNCTIONS_PARAM = "$3";

const LOG_REGCLASS = `${REGISTRY_SCHEMA}.${CHANGE_LOG_TABLE}`;

const PRESENT = `SELECT to_regclass(${REGCLASS_PARAM}) IS NOT NULL AS "present", EXISTS (
  SELECT FROM pg_trigger t
  JOIN pg_proc p ON p.oid = t.tgfoid AND p.proname = ANY(${FUNCTIONS_PARAM}::text[])
  JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = ${SCHEMA_PARAM}
) AS "watched"`;
const LOGGED = `SELECT EXISTS (SELECT FROM ${LOG}) AS "logged"`;
const TAKE_LOCK = `SELECT pg_try_advisory_lock(${LOCK_PARAM}) AS "took"`;
const RELEASE_LOCK = `SELECT pg_advisory_unlock(${LOCK_PARAM})`;

/**
 * One pass: delete everything past its retention, and record the highest `seq` that went.
 * A high-water is only comparable within one sequence epoch, and one statement makes the pass atomic.
 */
const REAP = `WITH "reaped" AS (
  DELETE FROM ${LOG}
   WHERE ${CREATED_COLUMN} < now() - (${RETENTION_PARAM}::bigint * interval '1 millisecond')
  RETURNING ${SEQ_COLUMN}
)
INSERT INTO ${REAPED} AS "r" (${SINGLETON_COLUMN}, ${HIGH_WATER_COLUMN}, ${EPOCH_COLUMN})
SELECT true, COALESCE(max(${SEQ_COLUMN}), 0), pg_postmaster_start_time() FROM "reaped"
ON CONFLICT (${SINGLETON_COLUMN}) DO UPDATE SET
  ${HIGH_WATER_COLUMN} = CASE
    WHEN "r".${EPOCH_COLUMN} = EXCLUDED.${EPOCH_COLUMN}
    THEN GREATEST("r".${HIGH_WATER_COLUMN}, EXCLUDED.${HIGH_WATER_COLUMN})
    ELSE EXCLUDED.${HIGH_WATER_COLUMN} END,
  ${EPOCH_COLUMN} = EXCLUDED.${EPOCH_COLUMN}`;

const REAP_FAILED =
  "the PostgreSQL change log could not be reaped and will grow until it can be; every table that was ever watched logs a row per write, and the log is UNLOGGED so only a restart empties it";

const REAP_RECOVERED = "the PostgreSQL change log is being reaped again";

/** What a reaping pass calls on its client: one statement at a time, its rows back. */
export interface ReapClient {
  query(text: string, values: unknown[]): Promise<{ rows: ResultRow[] }>;
}

let timer: NodeJS.Timeout | undefined;
let isReaping = false;
let isFailing = false;
let restingTicks = 0;

function Rest(retentionMs: number): void {
  restingTicks = Math.ceil(REST_MS / ReapInterval(retentionMs)) - 1;
}

/** Ends a rest at once, for a process that has just installed change triggers. */
export function WakeReaper(): void {
  restingTicks = 0;
}

/**
 * Deletes everything past its retention, under the advisory lock, giving the lock back on every
 * path that took it.
 *
 * The lock is released in a `finally` rather than after the delete because the failing pass is the
 * one that matters: a pass that threw while holding it would leave every other process's reaper
 * doing nothing for the lifetime of this session, and a log that is never reaped again is
 * unbounded growth rather than a missed tick.
 *
 * A missing log is not a failure — a process that has registered no schema has never run the
 * bootstrap, so there is nothing to reap and nothing to report. Checking costs one round trip on a
 * timer measured in minutes.
 *
 * Answers whether the delete actually ran, which the two early returns make a different question
 * from "did this throw": another process holding the lock is the ordinary case on every deployment
 * of more than one, and reading it as a reap would let it stand in for one that failed.
 *
 * A missing log, or one that no table's trigger writes to and that is empty after the delete,
 * starts the rest that `StartReaper` describes.
 */
export async function ReapOnce(
  client: ReapClient,
  retentionMs: number,
): Promise<boolean> {
  const present = await client.query(PRESENT, [
    LOG_REGCLASS,
    REGISTRY_SCHEMA,
    TRIGGER_FUNCTIONS,
  ]);
  if (!present.rows[0]?.present) {
    Rest(retentionMs);
    return false;
  }
  const lock = await client.query(TAKE_LOCK, [REAP_LOCK_KEY]);
  if (!lock.rows[0]?.took) {
    return false;
  }
  try {
    await client.query(REAP, [retentionMs]);
    if (
      !present.rows[0].watched &&
      !(await client.query(LOGGED, [])).rows[0]?.logged
    ) {
      Rest(retentionMs);
    }
  } finally {
    await client.query(RELEASE_LOCK, [REAP_LOCK_KEY]);
  }
  return true;
}

async function Borrowed(retentionMs: number): Promise<boolean> {
  const client = await AcquireClient();
  try {
    return await ReapOnce(client, retentionMs);
  } finally {
    client.release();
  }
}

/**
 * Whether a failure starts a run of failures, which is the only one reported, since a reaper that
 * cannot reap fails every tick. A pass that cannot run leaves the log growing, so it is an error,
 * not a warning.
 */
function StartsFailureRun(): boolean {
  if (isFailing) {
    return false;
  }
  isFailing = true;
  return true;
}

/** Reports the end of such a run, and only a delete that actually ran ends one. */
function ReportReaped(): void {
  if (!isFailing) {
    return;
  }
  isFailing = false;
  Logger.Info(REAP_RECOVERED);
}

/**
 * One tick: never two at once, and never loud — a failing pass is reported once and tried again.
 * The retention is read here synchronously rather than inside the pass.
 */
async function Tick(): Promise<void> {
  if (isReaping) {
    return;
  }
  if (restingTicks > 0) {
    restingTicks -= 1;
    return;
  }
  isReaping = true;
  try {
    if (await Borrowed(GetOptions().changeRetentionMs)) {
      ReportReaped();
    }
  } catch (err) {
    if (StartsFailureRun()) {
      Logger.Error(REAP_FAILED, err);
    }
  } finally {
    isReaping = false;
  }
}

export function ReapInterval(retentionMs: number): number {
  const interval = Math.floor(retentionMs / PASSES_PER_WINDOW);
  return Math.min(Math.max(SHORTEST_INTERVAL_MS, interval), LONGEST_TIMER_MS);
}

/**
 * Starts the reaper, and is idempotent so a reconnect does not leave two timers running.
 *
 * Owned by the connection rather than by a feed, and that is a decision rather than a convenience:
 * a table watched once carries its triggers forever, so the log grows whether or not any feed is
 * still open, and a database whose watchers have all exited would otherwise grow without bound. A
 * process that never opens a feed still reaps, because it may be the only one left connected.
 * When no table carries a change trigger and the log is empty, nothing can fill it, so the ticks do
 * nothing for an hour and leave an idle database alone. Installing triggers in this process ends
 * the rest; rows logged through triggers another process installed wait at most until it ends.
 *
 * The timer is `unref`'d for the same reason the cursor reaper's is — a timer that keeps the event
 * loop alive turns a clean exit into a hang, and the conformance runner exits on its own.
 *
 * **Both flags reset here, and the re-entrancy one is the load-bearing half.** `pool.end()` abandons
 * an acquisition still queued behind a busy pool rather than rejecting it, so a tick caught inside
 * `AcquireClient` at disconnect never settles and its `finally` never runs. Left set, `isReaping`
 * would turn every later tick into an immediate return — a process that reaps nothing again, for
 * the rest of its life, reporting nothing. Whatever that tick was doing belongs to a pool that no
 * longer exists.
 */
export function StartReaper(): void {
  StopReaper();
  isFailing = false;
  isReaping = false;
  WakeReaper();
  const started = setInterval(() => {
    void Tick();
  }, ReapInterval(GetOptions().changeRetentionMs));
  started.unref();
  timer = started;
}

/** Stops the reaper; registered below so `Disconnect` clears the timer rather than racing it. */
function StopReaper(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}

export function IsReaperRunning(): boolean {
  return timer !== undefined;
}

RegisterBeforeDisconnect(StopReaper);
