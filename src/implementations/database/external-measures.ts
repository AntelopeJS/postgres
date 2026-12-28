import type { Measure } from "@antelopejs/interface-database-catalog";
import type { PoolClient, QueryResultRow } from "pg";

import { AcquireClient } from "../../connection";
import { IsDocument, IsString } from "./guards";

const DEFAULT_STATEMENT_TIMEOUT_MS = 5000;
const LOCK_TIMEOUT_MS = 1000;
const SAVEPOINT = "measure";

/** Statement cancelled by `statement_timeout`, and lock wait ended by `lock_timeout`. */
const TIMEOUT_CODES: readonly string[] = ["57014", "55P03"];

let statementTimeoutMs = DEFAULT_STATEMENT_TIMEOUT_MS;

/**
 * Overrides the per-measure statement timeout, for the suite that proves a slow measure answers
 * `timeout`; no configuration reaches it.
 */
export function SetMeasureTimeoutForTests(ms?: number): void {
  statementTimeoutMs = ms ?? DEFAULT_STATEMENT_TIMEOUT_MS;
}

/**
 * One read-only transaction, rolled back to its start after a failed measure so the next one runs.
 * Measures asked for together are sent without waiting for each answer, each followed by its own
 * return to the start, unless `query_timeout` is set or the client is `pg-native`; then they run
 * one after another and only a failed one returns to the start.
 */
export interface MeasureSession {
  measure<T extends QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<Measure<T[]>>;
}

function Failed<T>(code: string): Measure<T> {
  return TIMEOUT_CODES.includes(code)
    ? { status: "timeout" }
    : { status: "error", code };
}

function SessionOver(client: PoolClient) {
  let isOpen = true;
  let sent: Promise<unknown> = Promise.resolve();
  const Open = () => {
    if (!isOpen) {
      throw new Error("The measures of this call have ended");
    }
  };
  async function OneByOne<T extends QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<Measure<T[]>> {
    Open();
    try {
      const result = await client.query<T>(sql, params);
      return { status: "ok", value: result.rows };
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      return Failed<T[]>(
        IsDocument(error) && IsString(error.code) ? error.code : "unknown",
      );
    }
  }
  async function InFlight<T extends QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<Measure<T[]>> {
    Open();
    const [measured, cleared] = await Promise.allSettled([
      client.query<T>(sql, params),
      client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`),
    ]);
    if (cleared.status === "rejected") {
      throw cleared.reason;
    }
    if (measured.status === "fulfilled") {
      return { status: "ok", value: measured.value.rows };
    }
    const error: unknown = measured.reason;
    return Failed<T[]>(
      IsDocument(error) && IsString(error.code) ? error.code : "unknown",
    );
  }
  const session: MeasureSession = {
    measure<T extends QueryResultRow>(sql: string, params?: unknown[]) {
      const run = client.pipeline
        ? InFlight<T>(sql, params)
        : sent.then(() => OneByOne<T>(sql, params));
      sent = Promise.allSettled([sent, run]);
      return run;
    },
  };
  return {
    session,
    async close() {
      isOpen = false;
      await sent;
    },
  };
}

let queue: Promise<unknown> = Promise.resolve();

/** Runs one call at a time per instance, so profiling never fans out over the client's pool. */
function Serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Runs `work` in a `READ ONLY` transaction with a statement and a lock timeout, and rolls it back:
 * nothing it does can write, whatever the connected role may, and nothing waits on the client's
 * locks for long.
 */
export function WithMeasures<T>(
  work: (session: MeasureSession) => Promise<T>,
): Promise<T> {
  return Serialized(async () => {
    const client = await AcquireClient();
    const sending: { pipeline: boolean } = client;
    const measures = SessionOver(client);
    try {
      await client.query(
        `BEGIN READ ONLY; SET LOCAL statement_timeout = ${statementTimeoutMs}; SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}; SAVEPOINT ${SAVEPOINT}`,
      );
      sending.pipeline =
        !("native" in client) && !client.connectionParameters.query_timeout;
      return await work(measures.session);
    } finally {
      await measures.close();
      sending.pipeline = false;
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
}

/** The first row of a measure, or the measure's failure. */
export function FirstRow<T, R>(
  measured: Measure<T[]>,
  read: (row: T) => R,
): Measure<R> {
  if (measured.status !== "ok") {
    return measured;
  }
  return { status: "ok", value: read(measured.value[0]) };
}

export function Mapped<T, R>(
  measured: Measure<T>,
  read: (value: T) => R,
): Measure<R> {
  return measured.status === "ok"
    ? { status: "ok", value: read(measured.value) }
    : measured;
}

export function ValueOf<T>(measured: Measure<T> | undefined): T | undefined {
  return measured?.status === "ok" ? measured.value : undefined;
}

/** Runs `work` over `items` one after another, never two statements at once. */
export async function Sequentially<T, R>(
  items: T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (const item of items) {
    results.push(await work(item));
  }
  return results;
}
