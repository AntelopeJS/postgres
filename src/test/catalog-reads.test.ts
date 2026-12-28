import { expect } from "chai";
import type { PoolClient } from "pg";
import type { SchemaDefinition } from "@antelopejs/interface-database/schema";

import { GetOptions } from "../config";
import { Connect, GetPool, Query } from "../connection";
import { StartReaper } from "../implementations/database/reaper";
import { QuoteIdentifier } from "../implementations/database/sql";
import { SchemaName } from "../implementations/database/identifier";
import { Catalog, FIELDS, Items, Reset, Sync } from "./indexes-fixture";

const FEW_TABLES = 2;
const MANY_TABLES = 9;

/** Makes PostgreSQL send each statement it runs back to the client that sent it, as a notice. */
const ECHO_STATEMENTS = "-c log_statement=all -c client_min_messages=log";

const SKU_INDEXED: SchemaDefinition = {
  items: { fields: FIELDS, indexes: { sku: {} } },
};

function Tables(count: number): SchemaDefinition {
  return Object.fromEntries(
    Array.from({ length: count }, (_, position) => [
      `t${position}`,
      SKU_INDEXED.items,
    ]),
  );
}

/** Runs work on connections of its own and answers how many statements reading `pg_class` it sent. */
async function CountCatalogReads(work: () => Promise<void>): Promise<number> {
  const options = GetOptions();
  let reads = 0;
  const count = ({ message = "" }: { message?: string }) => {
    reads += message.includes("pg_class") ? 1 : 0;
  };
  await Connect({
    ...options,
    pool: { ...options.pool, options: ECHO_STATEMENTS },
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
  return reads;
}

async function ReadsOfAnotherStart(count: number): Promise<number> {
  const schemaId = `catalog_reads_${count}`;
  await Reset(schemaId);
  await Sync(schemaId, Tables(count));
  return CountCatalogReads(() => Sync(schemaId, Tables(count)));
}

describe("the catalog reads of a registration", () => {
  it("are as many for a schema of many tables as for one of a few, not some per table", async () => {
    const few = await ReadsOfAnotherStart(FEW_TABLES);
    expect(few).to.be.above(0);
    expect(await ReadsOfAnotherStart(MANY_TABLES)).to.equal(few);
  });

  it("leave out the indexes of a materialized view that holds a table's name, rather than replace them", async () => {
    const schemaId = "catalog_reads_view";
    await Reset(schemaId);
    await Query(`CREATE SCHEMA ${QuoteIdentifier(SchemaName(schemaId))}`);
    await Query(
      `CREATE MATERIALIZED VIEW ${Items(schemaId)} AS SELECT ''::text AS _instance, 'a'::text AS sku`,
    );
    await Query(`CREATE INDEX items_sku ON ${Items(schemaId)} (sku)`);
    const before = await Catalog(schemaId);

    const outcome = await Sync(schemaId, SKU_INDEXED).then(
      () => "converged",
      (err: unknown) => String(err),
    );

    expect(outcome).to.contain('relation "items_sku" already exists');
    expect(await Catalog(schemaId)).to.deep.equal(before);
  });
});
