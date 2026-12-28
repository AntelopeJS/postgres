import { expect } from "chai";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { AcquireClient } from "../connection";
import { LOG } from "../implementations/database/changes";
import { WaitForIndexes } from "../implementations/database/schema";
import { EnsureTriggers } from "../implementations/database/migrate";
import { TableReference } from "../implementations/database/identifier";

const SCHEMA_ID = "change_log_updates";
const TABLE_ID = "orders";
const ROWS = 10_000;
/** Pairing the rows by a nested loop takes over 20 s, and by any other join under 1 s. */
const MOST_MS = 5000;

const DEFINITION: SchemaDefinition = {
  orders: { fields: { amount: "number" }, indexes: {} },
};

describe("the change log of a session that updates one row and then many", () => {
  before(async () => {
    const schema = new Schema(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(schema.id);
    await EnsureTriggers(SCHEMA_ID, TABLE_ID);
  });

  it(`logs ${ROWS} updated rows, each beside its old self, in under ${MOST_MS} ms`, async () => {
    const orders = TableReference(SCHEMA_ID, TABLE_ID);
    const client = await AcquireClient();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ${orders} ("_id", "amount") SELECT n::text, n FROM generate_series(1, ${ROWS}) n`,
      );
      await client.query(
        `UPDATE ${orders} SET "amount" = "amount" WHERE "_id" = '1'`,
      );
      await client.query(`SET LOCAL statement_timeout = ${MOST_MS}`);
      await client.query(`UPDATE ${orders} SET "amount" = "amount" + ${ROWS}`);
      const logged = await client.query(
        `SELECT count(*)::int AS "pairs" FROM ${LOG}
         WHERE "schema_id" = $1 AND "txid" = pg_current_xact_id() AND "op" = 'modified'
           AND "old_row" -> '_id' = "new_row" -> '_id'
           AND ("old_row" ->> 'amount')::int + ${ROWS} = ("new_row" ->> 'amount')::int`,
        [SCHEMA_ID],
      );
      expect(logged.rows).to.deep.equal([{ pairs: ROWS }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
