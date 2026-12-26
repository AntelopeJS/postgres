import { expect } from "chai";
import { setTimeout as delay } from "node:timers/promises";

import { AcquireClient, Query } from "../connection";

const LOCK_TIMEOUT_MS = 5000;
const POLL_MS = 10;

interface Change {
  sql: string;
  params: unknown[];
}

async function WaitForLockHeldBy(pid: number): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await Query(
      "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))",
      [pid],
    );
    if (result.rows.length > 0) {
      return;
    }
    await delay(POLL_MS);
  }
  throw new Error("competing writer never waited for the row lock");
}

/**
 * Runs `write` while another transaction holds the one row that `change` changed, commits that
 * transaction once `write` waits for the row, and answers what `write` answers.
 */
export async function Overtake<T>(
  change: Change,
  write: () => Promise<T>,
): Promise<T> {
  const first = await AcquireClient();
  try {
    const [{ pid }] = (
      await first.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows;
    await first.query("BEGIN");
    const changed = await first.query(change.sql, change.params);
    expect(changed.rowCount).to.equal(1);
    const pending = write();
    void pending.catch(() => {});
    await WaitForLockHeldBy(pid);
    await first.query("COMMIT");
    return await pending;
  } finally {
    await first.query("ROLLBACK");
    first.release();
  }
}
