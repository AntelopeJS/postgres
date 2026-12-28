import { expect } from "chai";
import { setTimeout as delay } from "node:timers/promises";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { AcquireClient, Query } from "../connection";
import { LOG, TriggerStatements } from "../implementations/database/changes";
import { EnsureTriggers } from "../implementations/database/migrate";
import { WaitForIndexes } from "../implementations/database/schema";
import { TableReference } from "../implementations/database/identifier";

const SCHEMA_ID = "change_triggers";

/** Far above a catalog read; an install that waits for the open write ends only once the write does. */
const PROMPT_INSTALL_MS = 500;

const TABLE: SchemaDefinition[string] = {
  fields: { name: "string" },
  indexes: {},
};

interface Damage {
  sql: (table: string) => string;
  keptBy: string;
}

/** Each table's triggers, installed as another process would, then damaged in one way. */
const DAMAGED = {
  dropped: {
    sql: (table) => `DROP TRIGGER antelopejs_changes_update ON ${table}`,
    keptBy: "a check that any of the three exists",
  },
  disabled: {
    sql: (table) =>
      `ALTER TABLE ${table} DISABLE TRIGGER antelopejs_changes_insert`,
    keptBy: "a check of names alone",
  },
  silenced: {
    sql: (table) =>
      `CREATE OR REPLACE TRIGGER antelopejs_changes_update AFTER UPDATE ON ${table}
REFERENCING OLD TABLE AS old_table NEW TABLE AS new_table
FOR EACH STATEMENT WHEN (false) EXECUTE FUNCTION __antelope.changes_modified()`,
    keptBy: "a check that ignores WHEN",
  },
} satisfies Record<string, Damage>;

const DEFINITION: SchemaDefinition = {
  held: TABLE,
  ...Object.fromEntries(Object.keys(DAMAGED).map((name) => [name, TABLE])),
};

/** What the log holds for one insert, update and delete on the table, rolled back afterwards. */
async function Logged(tableId: string): Promise<string[]> {
  const table = TableReference(SCHEMA_ID, tableId);
  const client = await AcquireClient();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO ${table} ("_id", "name") VALUES ('a', 'x')`,
    );
    await client.query(`UPDATE ${table} SET "name" = 'y'`);
    await client.query(`DELETE FROM ${table}`);
    const logged = await client.query<{ op: string }>(
      `SELECT "op" FROM ${LOG} WHERE "schema_id" = $1 AND "txid" = pg_current_xact_id() ORDER BY "seq"`,
      [SCHEMA_ID],
    );
    return logged.rows.map((row) => row.op);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("installing the triggers of a table another process already watched", () => {
  before(async () => {
    const schema = new Schema(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(schema.id);
    for (const tableId of Object.keys(DEFINITION)) {
      for (const statement of TriggerStatements(SCHEMA_ID, tableId)) {
        await Query(statement);
      }
    }
    for (const [tableId, damage] of Object.entries(DAMAGED)) {
      await Query(damage.sql(TableReference(SCHEMA_ID, tableId)));
    }
  });

  it("does not wait for an open write, which re-running CREATE OR REPLACE TRIGGER does", async () => {
    const writes = await AcquireClient();
    await writes.query("BEGIN");
    await writes.query(
      `INSERT INTO ${TableReference(SCHEMA_ID, "held")} ("_id") VALUES ('open')`,
    );
    const installed = EnsureTriggers(SCHEMA_ID, "held");
    const first = await Promise.race([
      installed.then(() => "installed"),
      delay(PROMPT_INSTALL_MS, "held back"),
    ]);
    await writes.query("ROLLBACK");
    writes.release();
    await installed;
    expect(first).to.equal("installed");
    expect(await Logged("held")).to.deep.equal([
      "added",
      "modified",
      "removed",
    ]);
  });

  for (const [tableId, { keptBy }] of Object.entries(DAMAGED)) {
    it(`repairs a trigger ${tableId} since, which ${keptBy} would keep`, async () => {
      await EnsureTriggers(SCHEMA_ID, tableId);
      expect(await Logged(tableId)).to.deep.equal([
        "added",
        "modified",
        "removed",
      ]);
    });
  }
});
