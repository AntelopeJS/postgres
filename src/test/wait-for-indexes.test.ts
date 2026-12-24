import { expect } from "chai";
import {
  CROSS_INSTANCE,
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { GetOptions } from "../config";
import { Connect, Disconnect, Query } from "../connection";
import { Schemas } from "../implementations/database/schema";
import { StartReaper } from "../implementations/database/reaper";
import {
  Catalog,
  DECLARED_INDEXES,
  DEFINITION,
  FIELDS,
  HoldWrites,
  Items,
  ReleaseWrites,
  Reset,
  Sync,
  UNINDEXED,
  WaitUntil,
} from "./indexes-fixture";

interface Tables {
  items: { _id?: string; sku: string; price: number };
}

const UNIQUE_SKU: SchemaDefinition = {
  items: { fields: FIELDS, indexes: { sku: { unique: true } } },
};

function SendEveryForm(schema: Schema<Tables>): Promise<void>[] {
  return [
    schema.waitForIndexes().run(),
    schema.instance().waitForIndexes().run(),
    schema.instance("acme").waitForIndexes().run(),
    schema.instance(CROSS_INSTANCE).waitForIndexes().run(),
  ];
}

function WaitInEveryForm(schema: Schema<Tables>) {
  return Promise.allSettled(SendEveryForm(schema));
}

const EVERY_FORM_RESOLVED = Array.from({ length: 4 }, () => ({
  status: "fulfilled",
  value: undefined,
}));

function expectEveryFormRejected(
  outcomes: Awaited<ReturnType<typeof WaitInEveryForm>>,
  reason: string,
): void {
  for (const outcome of outcomes) {
    expect(outcome.status).to.equal("rejected");
    expect(outcome.status === "rejected" && String(outcome.reason)).to.contain(
      reason,
    );
  }
}

async function BlockedBuild(schemaId: string) {
  await Reset(schemaId);
  await Sync(schemaId, UNINDEXED);
  const writes = await HoldWrites(schemaId);
  const schema = new Schema<Tables>(schemaId, DEFINITION);
  await WaitUntil(async () => (await Catalog(schemaId)).length > 0);
  return { schema, writes };
}

async function expectIndexesBuilt(schemaId: string, names: string[]) {
  const indexes = await Catalog(schemaId);
  expect(indexes.map((index) => index.name)).to.deep.equal(names);
  expect(indexes.every((index) => index.valid)).to.equal(true);
}

describe("waitForIndexes", () => {
  it("resolves once the indexes are built, while another query answers before", async () => {
    const schemaId = "wait_indexes_built";
    const { schema, writes } = await BlockedBuild(schemaId);
    const waits = SendEveryForm(schema);
    const count = schema.instance().table("items").count().run();

    expect(await Promise.race([...waits, count])).to.equal(0);

    await ReleaseWrites(writes);
    expect(await Promise.allSettled(waits)).to.deep.equal(EVERY_FORM_RESOLVED);
    await expectIndexesBuilt(schemaId, DECLARED_INDEXES);
  });

  it("rejects with the reason a build failed, lets writes through, and resolves once a definition builds the indexes", async () => {
    const schemaId = "wait_indexes_failed";
    await Reset(schemaId);
    await Sync(schemaId, UNINDEXED);
    await Query(
      `INSERT INTO ${Items(schemaId)} (_id, sku) VALUES ('a', 'dup'), ('b', 'dup')`,
    );
    const schema = new Schema<Tables>(schemaId, UNIQUE_SKU);
    const items = schema.instance().table("items");

    expectEveryFormRejected(
      await WaitInEveryForm(schema),
      "could not create unique index",
    );
    await items.insert({ _id: "c", sku: "dup", price: 1 }).run();
    expect(await items.count().run()).to.equal(3);

    await Query(`DELETE FROM ${Items(schemaId)} WHERE _id <> 'a'`);
    const repaired = new Schema<Tables>(schemaId, UNIQUE_SKU);
    expect(await WaitInEveryForm(repaired)).to.deep.equal(EVERY_FORM_RESOLVED);
    await expectIndexesBuilt(schemaId, ["items_sku"]);
  });

  it("rejects when a disconnect stops the build, and resolves once a definition builds the indexes", async () => {
    const schemaId = "wait_indexes_stopped";
    const options = GetOptions();
    const { schema, writes } = await BlockedBuild(schemaId);
    const waiting = WaitInEveryForm(schema);

    const disconnected = Disconnect();
    try {
      expectEveryFormRejected(await waiting, "the adapter is disconnecting");
    } finally {
      await ReleaseWrites(writes);
      await disconnected;
      await Connect(options);
      StartReaper();
    }

    const repaired = new Schema<Tables>(schemaId, DEFINITION);
    expect(await WaitInEveryForm(repaired)).to.deep.equal(EVERY_FORM_RESOLVED);
    await expectIndexesBuilt(schemaId, DECLARED_INDEXES);
  });

  it("rejects for a schema that is no longer registered, whose indexes nothing builds", async () => {
    const schemaId = "wait_indexes_unregistered";
    await Reset(schemaId);
    const schema = new Schema<Tables>(schemaId, DEFINITION);
    expect(await WaitInEveryForm(schema)).to.deep.equal(EVERY_FORM_RESOLVED);
    Schemas.unregister(schemaId);
    expectEveryFormRejected(
      await WaitInEveryForm(schema),
      `Unknown schema '${schemaId}'`,
    );
  });
});
