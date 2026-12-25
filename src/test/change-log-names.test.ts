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

const SCHEMA_ID = "change_log_names";
const TABLE_ID = "orders";

const DEFINITION: SchemaDefinition = {
  orders: { fields: { name: "string" }, indexes: {} },
};

function Refusing(signature: string, returns: string): string {
  return `CREATE FUNCTION own_names.${signature} RETURNS ${returns} LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'the change log called own_names.${signature}'; END $$`;
}

/** A schema with its own version of every function and operator the change log uses. */
const OWN_NAMES = [
  "CREATE SCHEMA own_names",
  Refusing("pg_notify(text, text)", "void"),
  Refusing("to_jsonb(anyelement)", "jsonb"),
  Refusing("joined(name, name)", "text"),
  "CREATE OPERATOR own_names.|| (LEFTARG = name, RIGHTARG = name, FUNCTION = own_names.joined)",
  Refusing("same(text, text)", "boolean"),
  "CREATE OPERATOR own_names.= (LEFTARG = text, RIGHTARG = text, FUNCTION = own_names.same)",
];

describe("the change log of a table written under another search_path", () => {
  before(async () => {
    const schema = new Schema(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(schema.id);
    await EnsureTriggers(SCHEMA_ID, TABLE_ID);
  });

  it("uses the functions and operators of pg_catalog", async () => {
    const orders = TableReference(SCHEMA_ID, TABLE_ID);
    const client = await AcquireClient();
    try {
      await client.query("BEGIN");
      for (const statement of OWN_NAMES) {
        await client.query(statement);
      }
      await client.query("SET LOCAL search_path = own_names, pg_catalog");
      await client.query(
        `INSERT INTO ${orders} ("_id", "name") VALUES ('one', 'first')`,
      );
      await client.query(`UPDATE ${orders} SET "name" = 'second'`);
      await client.query(`DELETE FROM ${orders}`);
      await client.query("SET LOCAL search_path = pg_catalog");
      const logged = await client.query(
        `SELECT "op", "old_row" ->> 'name' AS "old", "new_row" ->> 'name' AS "new"
         FROM ${LOG} WHERE "schema_id" = $1 AND "txid" = pg_current_xact_id() ORDER BY "seq"`,
        [SCHEMA_ID],
      );
      expect(logged.rows).to.deep.equal([
        { op: "added", old: null, new: "first" },
        { op: "modified", old: "first", new: "second" },
        { op: "removed", old: "second", new: null },
      ]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
