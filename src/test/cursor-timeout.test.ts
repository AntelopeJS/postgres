import { expect } from "chai";
import { Pool } from "pg";

import { ConnectionConfig } from "../config";
import { GuardHeldClient, Query } from "../connection";
import { ReadCursorBatch } from "../implementations/database/cursors";
import { WaitUntil } from "./indexes-fixture";
import { NextReqId } from "./unit/cursors-fixture";

const APPLICATION = "cursor_timeout";
const QUERY_TIMEOUT_MS = 500;
const SLOW_SQL = "SELECT pg_sleep(2)";

async function IsFetchOver(): Promise<boolean> {
  const { rows } = await Query(
    "SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND state = 'active'",
    [APPLICATION],
  );
  return rows.length === 0;
}

describe("a cursor whose FETCH outlasts the pool's query_timeout", () => {
  let pool: Pool;

  before(async () => {
    await Query("DROP TABLE IF EXISTS cursor_timeout");
    await Query("CREATE TABLE cursor_timeout (n int)");
    pool = new Pool({
      ...ConnectionConfig(),
      application_name: APPLICATION,
      max: 1,
      query_timeout: QUERY_TIMEOUT_MS,
    });
  });

  after(async () => {
    await pool.end();
    await Query("DROP TABLE cursor_timeout");
  });

  it("leaves the next insert stored, where releasing its client loses the insert in the cursor's open transaction", async () => {
    const outcome = await ReadCursorBatch(NextReqId(), () =>
      Promise.resolve({
        sql: SLOW_SQL,
        params: [],
        decode: (rows) => rows,
        acquire: () => pool.connect().then(GuardHeldClient),
      }),
    ).catch(String);
    expect(outcome).to.contain("Query read timeout");
    await WaitUntil(IsFetchOver);

    await pool.query("INSERT INTO cursor_timeout VALUES (1)");

    const { rows } = await Query("SELECT n FROM cursor_timeout");
    expect(rows).to.deep.equal([{ n: 1 }]);
  });
});
