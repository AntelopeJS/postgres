import { expect } from "chai";
import type { PoolClient } from "pg";
import type { SchemaDefinition } from "@antelopejs/interface-database/schema";

import { GetOptions } from "../config";
import { AcquireClient, Connect, GetPool, Query } from "../connection";
import { StartReaper } from "../implementations/database/reaper";
import { SchemaName } from "../implementations/database/identifier";
import { Schemas, WaitForIndexes } from "../implementations/database/schema";
import {
  Catalog,
  DECLARED_INDEXES,
  DEFINITION,
  FIELDS,
  Items,
  Reset,
  Sync,
  WaitUntil,
} from "./indexes-fixture";

const FEW_SCHEMAS = 2;
const MANY_SCHEMAS = 12;
const BEHIND = 1;

/** Makes PostgreSQL send each statement it runs back to the client that sent it, as a notice. */
const ECHO_STATEMENTS = "-c log_statement=all -c client_min_messages=log";
const ECHOED = /^(statement|execute )/;

const WIDENED: SchemaDefinition = {
  items: {
    fields: { ...FIELDS, color: "string" },
    indexes: { ...DEFINITION.items.indexes, color: {} },
  },
};

const HOLD_TABLES_LOCK =
  "SELECT pg_advisory_xact_lock(hashtextextended('antelopejs:converge:tables:' || $1, 0))";

function Names(prefix: string, count: number): string[] {
  return Array.from(
    { length: count },
    (_, position) => `${prefix}_${position}`,
  );
}

/** Registers every schema in one turn of the event loop, as the modules of a starting process do. */
async function Start(
  schemaIds: readonly string[],
  definitionOf: (position: number) => SchemaDefinition = () => DEFINITION,
): Promise<void> {
  for (const [position, schemaId] of schemaIds.entries()) {
    void Schemas.register(schemaId, definitionOf(position));
  }
  await Promise.all(schemaIds.map(WaitForIndexes));
}

async function StartFresh(schemaIds: readonly string[]): Promise<void> {
  await Promise.all(schemaIds.map(Reset));
  await Start(schemaIds);
}

/** Runs work on connections of its own and answers how many statements they sent. */
async function CountStatements(work: () => Promise<void>): Promise<number> {
  const options = GetOptions();
  let sent = 0;
  const count = ({ message = "" }: { message?: string }) => {
    sent += ECHOED.test(message) ? 1 : 0;
  };
  await Connect({
    ...options,
    pool: { ...options.pool, max: 1, options: ECHO_STATEMENTS },
  });
  try {
    GetPool().on("acquire", (client: PoolClient) => {
      client.off("notice", count).on("notice", count);
    });
    await work();
  } finally {
    await Connect(options);
    StartReaper();
  }
  return sent;
}

async function StatementsOfAnotherStart(count: number): Promise<number> {
  const schemaIds = Names(`start_converged_${count}`, count);
  await StartFresh(schemaIds);
  return CountStatements(() => Start(schemaIds));
}

async function Columns(schemaId: string): Promise<string[]> {
  const result = await Query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1",
    [SchemaName(schemaId)],
  );
  return result.rows.map((row) => row.name);
}

async function IsSomethingBlockedBy(client: PoolClient): Promise<boolean> {
  const own = await client.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  const blocked = await Query(
    "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))",
    [own.rows[0].pid],
  );
  return blocked.rows.length > 0;
}

describe("a start whose schemas are already converged", () => {
  it("sends as many statements for many schemas as for a few, not some per schema", async () => {
    const few = await StatementsOfAnotherStart(FEW_SCHEMAS);
    expect(few).to.be.above(0);
    expect(await StatementsOfAnotherStart(MANY_SCHEMAS)).to.equal(few);
  });

  it("still converges the one schema among them that is behind its definition", async () => {
    const schemaIds = Names("start_one_behind", FEW_SCHEMAS + 1);
    await Promise.all(schemaIds.map(Reset));
    await Start(schemaIds, (position) =>
      position === BEHIND ? DEFINITION : WIDENED,
    );
    expect(await Columns(schemaIds[BEHIND])).to.not.include("color");

    await Start(schemaIds, () => WIDENED);

    expect(await Columns(schemaIds[BEHIND])).to.include("color");
    const indexes = await Catalog(schemaIds[BEHIND]);
    expect(indexes.map((index) => index.name)).to.have.members([
      ...DECLARED_INDEXES,
      "items_color",
    ]);
    expect(indexes.every((index) => index.valid)).to.equal(true);
  });

  it("waits for another process that is altering a schema, then reads what it left", async () => {
    const schemaId = "start_while_altered";
    await Reset(schemaId);
    await Sync(schemaId);
    const other = await AcquireClient();
    try {
      await other.query("BEGIN");
      await other.query(HOLD_TABLES_LOCK, [SchemaName(schemaId)]);
      await other.query(`ALTER TABLE ${Items(schemaId)} DROP COLUMN price`);
      const start = Sync(schemaId);
      await WaitUntil(() => IsSomethingBlockedBy(other));
      await other.query("COMMIT");
      await start;
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    expect(await Columns(schemaId)).to.include("price");
    const indexes = await Catalog(schemaId);
    expect(indexes.map((index) => index.name)).to.deep.equal(DECLARED_INDEXES);
  });
});
