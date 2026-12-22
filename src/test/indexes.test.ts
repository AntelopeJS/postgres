import { expect } from "chai";
import {
  CROSS_INSTANCE,
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { Query } from "../connection";
import { Render } from "../implementations/database/render";
import { ParseSchema } from "../implementations/database/fields";
import { BuildRoot } from "../implementations/database/selection";
import { DecodingContext } from "../implementations/database/context";
import { CompileSubquery } from "../implementations/database/subquery";
import { CompileExpression } from "../implementations/database/expression";
import { ConvergeTables } from "../implementations/database/migrate";
import { BuildIndexes } from "../implementations/database/index-phase";
import {
  QualifiedName,
  SchemaName,
} from "../implementations/database/identifier";
import {
  ApplyStages,
  CompileRelation,
} from "../implementations/database/pipeline";
import {
  CaptureWarnings,
  Catalog,
  type CatalogIndex,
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
import {
  WaitForIndexes,
  WaitForSchemaReady,
} from "../implementations/database/schema";

interface Item {
  _id?: string;
  sku: string;
  price: number;
}

interface Tables {
  items: Item;
}

interface CompiledRead {
  sql: string;
  params: unknown[];
}

interface Settling {
  isSettled: boolean;
  done: Promise<void>;
}

interface Reads {
  scoped: Item[];
  crossInstance: Item[];
  ordered: Item[];
}

type InstanceId = string | typeof CROSS_INSTANCE;

const WIDENED: SchemaDefinition = {
  items: {
    fields: FIELDS,
    indexes: {
      sku: { crossInstance: true },
      price: { fields: ["price", "sku"] },
    },
  },
};

const INSTANCES = ["alpha", "beta", "gamma"];
const SCOPED_INSTANCE = "beta";
const ROWS_PER_INSTANCE = 2000;
const SMALL_ROWS_PER_INSTANCE = 40;
const CONCURRENT_INITS = 3;
const LOOKED_UP_SKU = "sku-7";
const POPULATE_TIMEOUT_MS = 60_000;

async function CatalogIndexNamed(
  schemaId: string,
  name: string,
): Promise<CatalogIndex | undefined> {
  return (await Catalog(schemaId)).find((index) => index.name === name);
}

function Track(promise: Promise<void>): Settling {
  const settling: Settling = { isSettled: false, done: promise };
  settling.done = promise.then(() => {
    settling.isSettled = true;
  });
  return settling;
}

async function Seed(schema: Schema<Tables>, rowsPerInstance: number) {
  for (const instance of INSTANCES) {
    await schema.createInstance(instance).run();
    const rows = Array.from({ length: rowsPerInstance }, (_, n) => ({
      _id: `${instance}-${n}`,
      sku: `sku-${n}`,
      price: n,
    }));
    await schema.instance(instance).table("items").insert(rows).run();
  }
}

function ById(left: Item, right: Item): number {
  return String(left._id).localeCompare(String(right._id));
}

function Lookup(schema: Schema<Tables>, instance: InstanceId) {
  return schema.instance(instance).table("items").getAll(LOOKED_UP_SKU, "sku");
}

async function ReadEverything(schema: Schema<Tables>): Promise<Reads> {
  const scoped = await Lookup(schema, SCOPED_INSTANCE).run();
  const crossInstance = await Lookup(schema, CROSS_INSTANCE).run();
  const ordered = await schema
    .instance(CROSS_INSTANCE)
    .table("items")
    .orderBy("price")
    .slice(0, INSTANCES.length)
    .run();
  return {
    scoped: [...scoped].sort(ById),
    crossInstance: [...crossInstance].sort(ById),
    ordered: [...ordered].map((row) => ({ ...row, _id: undefined })),
  };
}

function Compile(schema: Schema<Tables>, instance: InstanceId): CompiledRead {
  const context = new DecodingContext({
    expression: CompileExpression,
    subquery: CompileSubquery,
    relation: CompileRelation,
  });
  const stages = Lookup(schema, instance).build();
  const root = BuildRoot(stages, context);
  const relation = ApplyStages(root.relation, root.rest, context);
  return { sql: Render(relation), params: context.params.all() };
}

async function Explain(
  schema: Schema<Tables>,
  instance: InstanceId,
): Promise<string> {
  const compiled = Compile(schema, instance);
  const plan = await Query<{ "QUERY PLAN": string }>(
    `EXPLAIN ${compiled.sql}`,
    compiled.params,
  );
  return plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
}

async function Populated(schemaId: string): Promise<Schema<Tables>> {
  await Reset(schemaId);
  const schema = new Schema<Tables>(schemaId, DEFINITION);
  await WaitForIndexes(schemaId);
  await Seed(schema, ROWS_PER_INSTANCE);
  await Query(`ANALYZE ${Items(schemaId)}`);
  return schema;
}

describe("instance-aware secondary indexes", () => {
  it("builds the prefixed index and, for crossInstance, its unprefixed __g twin", async () => {
    const schemaId = "indexes_cross_instance";
    await Reset(schemaId);
    await Sync(schemaId);
    const indexes = await Catalog(schemaId);
    expect(indexes.map((index) => index.name)).to.deep.equal(DECLARED_INDEXES);
    expect(indexes.every((index) => index.valid)).to.equal(true);
    const byName = new Map(indexes.map((index) => [index.name, index]));
    expect(byName.get("items_sku")?.definition).to.contain("(_instance, sku)");
    expect(byName.get("items_sku__g")?.definition).to.contain("(sku)");
    expect(byName.get("items_price")?.definition).to.contain(
      "(_instance, price)",
    );
  });

  it("converges once when several connections initialize the schema at the same time", async () => {
    const schemaId = "indexes_concurrent_init";
    await Reset(schemaId);
    const inits = Array.from({ length: CONCURRENT_INITS }, () =>
      Sync(schemaId),
    );
    await Promise.all(inits);
    const indexes = await Catalog(schemaId);
    expect(indexes.map((index) => index.name)).to.deep.equal(DECLARED_INDEXES);
    expect(indexes.every((index) => index.valid)).to.equal(true);
    expect(indexes.every((index) => index.signature !== null)).to.equal(true);
  });

  it("drops and rebuilds an index a failed concurrent build left invalid", async () => {
    const schemaId = "indexes_invalid_repair";
    await Reset(schemaId);
    await Sync(schemaId);
    const table = Items(schemaId);
    const index = QualifiedName(SchemaName(schemaId), "items_sku");
    await Query(
      `INSERT INTO ${table} (_id, sku, price) VALUES ('a', 'dup', 1), ('b', 'dup', 2)`,
    );
    await Query(`DROP INDEX ${index}`);
    const failed = Query(
      `CREATE UNIQUE INDEX CONCURRENTLY "items_sku" ON ${table} (_instance, sku)`,
    );
    await failed.then(
      () => expect.fail("the unique build should have failed"),
      () => undefined,
    );
    const broken = await CatalogIndexNamed(schemaId, "items_sku");
    expect(broken?.valid).to.equal(false);

    await Sync(schemaId);

    const repaired = await CatalogIndexNamed(schemaId, "items_sku");
    expect(repaired?.valid).to.equal(true);
    expect(repaired?.unique).to.equal(false);
    expect(repaired?.signature).to.equal(
      `antelopejs:1:btree:"_instance","sku"`,
    );
  });

  it("builds a drifted index's replacement under __next and swaps it in", async () => {
    const schemaId = "indexes_replacement_swap";
    await Reset(schemaId);
    await Sync(schemaId);
    const before = await CatalogIndexNamed(schemaId, "items_price");

    await Sync(schemaId, WIDENED);

    const indexes = await Catalog(schemaId);
    expect(indexes.map((index) => index.name)).to.deep.equal(DECLARED_INDEXES);
    const after = indexes.find((index) => index.name === "items_price");
    expect(after?.oid).to.not.equal(before?.oid);
    expect(after?.valid).to.equal(true);
    expect(after?.definition).to.contain("(_instance, price, sku)");
    expect(after?.signature).to.equal(
      `antelopejs:1:btree:"_instance","price","sku"`,
    );
  });
});

describe("the background index phase", () => {
  it("answers queries while the index phase is still building, with the same rows as after", async () => {
    const schemaId = "indexes_background_phase";
    await Reset(schemaId);
    const bare = new Schema<Tables>(schemaId, UNINDEXED);
    await WaitForIndexes(schemaId);
    await Seed(bare, SMALL_ROWS_PER_INSTANCE);
    const writes = await HoldWrites(schemaId);

    const schema = new Schema<Tables>(schemaId, DEFINITION);
    await WaitForSchemaReady(schemaId);
    const indexing = Track(WaitForIndexes(schemaId));
    const during = await ReadEverything(schema);
    const pending = await CatalogIndexNamed(schemaId, "items_sku");
    expect(indexing.isSettled).to.equal(false);
    expect(pending?.valid ?? false).to.equal(false);

    await ReleaseWrites(writes);
    await indexing.done;
    const built = await Catalog(schemaId);
    expect(built.map((index) => index.name)).to.deep.equal(DECLARED_INDEXES);
    expect(built.every((index) => index.valid)).to.equal(true);
    expect(await ReadEverything(schema)).to.deep.equal(during);
    expect(during.crossInstance).to.have.lengthOf(INSTANCES.length);
  });

  it("converges the tables of a second init while the builds of the first still run", async () => {
    const schemaId = "indexes_second_init";
    await Reset(schemaId);
    await Sync(schemaId, UNINDEXED);
    const writes = await HoldWrites(schemaId);
    const model = ParseSchema(schemaId, DEFINITION);

    const plans = await ConvergeTables(schemaId, DEFINITION, model);
    const first = Track(BuildIndexes(schemaId, plans));
    await WaitUntil(async () => (await Catalog(schemaId)).length > 0);
    await ConvergeTables(schemaId, DEFINITION, model);
    const second = BuildIndexes(schemaId, plans);
    expect(first.isSettled).to.equal(false);

    await ReleaseWrites(writes);
    await Promise.all([first.done, second]);
    const indexes = await Catalog(schemaId);
    expect(indexes.map((index) => index.name)).to.deep.equal(DECLARED_INDEXES);
    expect(indexes.every((index) => index.valid)).to.equal(true);
  });
});

describe("cross-instance reads of secondary indexes", () => {
  describe("on a populated table", () => {
    let schema: Schema<Tables>;

    before(async function () {
      this.timeout(POPULATE_TIMEOUT_MS);
      schema = await Populated("indexes_planner");
    });

    it("serves a cross-instance equality on a crossInstance index from __g", async () => {
      expect(await Explain(schema, CROSS_INSTANCE)).to.contain("items_sku__g");
    });

    it("returns the same rows scoped and cross-instance, the scoped read keeping the prefixed index", async () => {
      const scopedPlan = await Explain(schema, SCOPED_INSTANCE);
      expect(scopedPlan).to.match(/items_sku\b/);
      expect(scopedPlan).to.not.contain("items_sku__g");

      const crossInstance = await Lookup(schema, CROSS_INSTANCE).run();
      const perInstance = await Promise.all(
        INSTANCES.map((instance) => Lookup(schema, instance).run()),
      );
      expect([...crossInstance].sort(ById)).to.deep.equal(
        perInstance.flat().sort(ById),
      );
    });
  });

  it("warns once per schema, table and index a CROSS_INSTANCE scan does not serve", async () => {
    const schemaId = "indexes_scan_warning";
    await Reset(schemaId);
    const schema = new Schema<Tables>(schemaId, DEFINITION);
    await WaitForIndexes(schemaId);
    const crossInstance = schema.instance(CROSS_INSTANCE).table("items");
    const scoped = schema.instance(SCOPED_INSTANCE).table("items");

    const warnings = await CaptureWarnings(async () => {
      await crossInstance.getAll(1, "price").run();
      await crossInstance.getAll(2, "price").run();
      await crossInstance.orderBy("price").run();
      await crossInstance.getAll(LOOKED_UP_SKU, "sku").run();
      await crossInstance.getAll(LOOKED_UP_SKU, "undeclared").run();
      await scoped.getAll(1, "price").run();
    });

    expect(warnings).to.have.lengthOf(1);
    expect(warnings[0]).to.contain(`'${schemaId}.items'`);
    expect(warnings[0]).to.contain("index 'price'");
  });
});
