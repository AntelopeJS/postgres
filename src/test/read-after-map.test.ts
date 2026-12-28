import { expect } from "chai";
import type { ValueProxy } from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { PlanCost } from "./plan-cost";
import { Query } from "../connection";
import { QuoteIdentifier } from "../implementations/database/sql";
import {
  QualifiedName,
  SchemaName,
} from "../implementations/database/identifier";
import { Schemas, WaitForIndexes } from "../implementations/database/schema";

interface Customer {
  _id: string;
  name: string;
}

interface Order {
  _id: string;
  customer: string;
  note: string;
  rank?: number | string | null;
}

interface Tables {
  customers: Customer;
  orders: Order;
}

const SCHEMA_ID = "read_after_map";
const INSTANCE = "one";
const LARGE = "large";
const OVERFLOWING = "overflowing";
const PAGED = "paged";
const LARGE_ORDERS = 2000;
const PAGE = 5;
const FLOOR = 5;
const MOST_COST_RATIO = 2;
const LARGEST = Number.MAX_VALUE;
const PADDING = 12;

const BEFORE_RANK: SchemaDefinition = {
  customers: { fields: { name: "string" }, indexes: {} },
  orders: { fields: { customer: "string", note: "string" }, indexes: {} },
};

const WITH_RANK: SchemaDefinition = {
  ...BEFORE_RANK,
  orders: {
    fields: { customer: "string", note: "string", rank: "number" },
    indexes: {},
  },
};

const CUSTOMERS: Customer[] = [
  { _id: "c1", name: "Ada" },
  { _id: "c2", name: "Bob" },
];

const ORDERS: Order[] = [
  { _id: "o1", customer: "c1", note: "n1", rank: 3 },
  { _id: "o2", customer: "c2", note: "n2", rank: "first" },
  { _id: "o3", customer: "c1", note: "n3", rank: null },
  { _id: "o4", customer: "c2", note: "n4", rank: 1 },
];

let schema: Schema<Tables>;

function Table<K extends keyof Tables>(table: K, instance = INSTANCE) {
  return schema.instance(instance).table(table);
}

/** Orders with the name of their customer beside its key, as a list with a joined field reads them. */
function Joined(instance: string) {
  return Table("orders", instance)
    .map((row) => row.merge({ kept: row.key("customer") }))
    .lookup(Table("customers", instance), "customer", "_id")
    .map((row) =>
      row.merge({
        customerName: row.key("customer").key("name").default(null),
        customer: row.key("kept"),
      }),
    )
    .without("kept");
}

function Doubled(instance: string) {
  return Table("orders", instance).map((row) =>
    row.merge({ doubled: row.key("rank").mul(2) }),
  );
}

/** Work that PostgreSQL costs above a doubling, so that it would test the doubling first. */
function DearerThanDoubling(note: ValueProxy<string>): ValueProxy<string> {
  return Array.from({ length: PADDING }).reduce<ValueProxy<string>>(
    (padded) => padded.concat("!"),
    note,
  );
}

async function Converge(definition: SchemaDefinition): Promise<void> {
  schema = new Schema<Tables>(SCHEMA_ID, definition);
  await Schemas.register(SCHEMA_ID, definition);
  await WaitForIndexes(SCHEMA_ID);
}

/**
 * Leaves `rank` in the overflow document of two orders: one held a text and one a null when the
 * field was declared as a number, which its column can hold neither of. All four are then ranked
 * in the column alone, as rows that version 0.4.15 updated are.
 */
async function SeedTables(): Promise<void> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
  );
  await Converge(BEFORE_RANK);
  await schema.createInstance(INSTANCE).run();
  await schema.createInstance(LARGE).run();
  await schema.createInstance(OVERFLOWING).run();
  await schema.createInstance(PAGED).run();
  await Table("customers").insert(CUSTOMERS).run();
  await Table("orders").insert(ORDERS).run();
  await Converge(WITH_RANK);
  await Query(
    `UPDATE ${QualifiedName(SchemaName(SCHEMA_ID), "orders")}
      SET rank = CASE _id WHEN 'o2' THEN 2 ELSE 4 END WHERE rank IS NULL`,
  );
  await Table("customers", LARGE).insert(CUSTOMERS).run();
  await Table("orders", LARGE)
    .insert(
      Array.from({ length: LARGE_ORDERS }, (_, n) => ({
        _id: `o${n}`,
        customer: CUSTOMERS[n % CUSTOMERS.length]._id,
        note: `note ${n}`,
        rank: n,
      })),
    )
    .run();
  for (const table of ["customers", "orders"]) {
    await Query(`ANALYZE ${QualifiedName(SchemaName(SCHEMA_ID), table)}`);
  }
}

describe("a filter or a sort after a map that merges into its row", () => {
  before(SeedTables);

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
    await schema.destroyInstance(LARGE).run();
    await schema.destroyInstance(OVERFLOWING).run();
    await schema.destroyInstance(PAGED).run();
  });

  it("costs a filter about what it costs without the map", async () => {
    const orders = Table("orders", LARGE);
    const cost = await PlanCost(
      Doubled(LARGE).filter((row) => row.key("doubled").gt(FLOOR)),
    );
    const direct = await PlanCost(
      orders.filter((row) => row.key("rank").mul(2).gt(FLOOR)),
    );
    expect(cost / direct).to.be.below(MOST_COST_RATIO);
  });

  it("costs a sorted page about what it costs with the sort ahead of the map", async () => {
    const cost = await PlanCost(Doubled(LARGE).orderBy("note").slice(0, PAGE));
    const direct = await PlanCost(
      Table("orders", LARGE).orderBy("note").slice(0, PAGE),
    );
    expect(cost / direct).to.be.below(MOST_COST_RATIO);
  });

  it("filters and sorts on a looked-up field and on the row's own fields", async () => {
    const rows = await Joined(INSTANCE)
      .orderBy("note", "desc")
      .filter((row) => row.key("customerName").eq("Bob"))
      .run();
    expect(
      rows.map((row) => [row._id, row.customer, row.customerName]),
    ).to.deep.equal([
      ["o4", "c2", "Bob"],
      ["o2", "c2", "Bob"],
    ]);
  });

  it("compares the value the row answers, where the overflow document still holds the key", async () => {
    const ranked = Joined(INSTANCE);
    const rows = await ranked.orderBy("_id").run();
    expect(rows.map((row) => row.rank)).to.deep.equal([3, "first", null, 1]);
    const above = await ranked.filter((row) => row.key("rank").gt(1)).run();
    expect(above.map((row) => row._id)).to.deep.equal(["o1"]);
    const sorted = await ranked.orderBy("rank").slice(0, 2).run();
    expect(sorted.map((row) => row._id)).to.deep.equal(["o4", "o1"]);
  });

  it("computes a member only for the rows an earlier filter kept", async () => {
    await Table("orders", OVERFLOWING)
      .insert([
        {
          _id: "o1",
          customer: "c1",
          note: "too large to double",
          rank: LARGEST,
        },
        { _id: "o2", customer: "c1", note: "small", rank: 1 },
      ])
      .run();
    const rows = await Table("orders", OVERFLOWING)
      .filter((row) =>
        DearerThanDoubling(row.key("note")).eq(`small${"!".repeat(PADDING)}`),
      )
      .map((row) => row.merge({ doubled: row.key("rank").mul(2) }))
      .filter((row) => row.key("doubled").gt(1))
      .run();
    expect(rows.map((row) => row._id)).to.deep.equal(["o2"]);
  });

  it("computes a member only for the rows of a sorted page, in the page's order", async () => {
    await Table("orders", PAGED)
      .insert([
        { _id: "p1", customer: "c1", note: "b", rank: 1 },
        { _id: "p2", customer: "c1", note: "a", rank: LARGEST },
        { _id: "p3", customer: "c1", note: "c", rank: 2 },
        { _id: "p4", customer: "c1", note: "c", rank: 3 },
        { _id: "p5", customer: "c1", note: "d", rank: LARGEST },
      ])
      .run();
    const rows = await Table("orders", PAGED)
      .orderBy("_id", "desc")
      .orderBy("note")
      .map((row) => ({ _id: row.key("_id"), doubled: row.key("rank").mul(2) }))
      .slice(1, 3)
      .run();
    expect(rows).to.deep.equal([
      { _id: "p1", doubled: 2 },
      { _id: "p4", doubled: 6 },
      { _id: "p3", doubled: 4 },
    ]);
  });

  it("orders a nested stream by a member that a constant computes", async () => {
    const [row] = await Table("orders")
      .orderBy("_id")
      .slice(0, 1)
      .map(() => ({
        names: Table("customers")
          .map((customer) =>
            customer.merge({ label: customer.key("name").concat("!") }),
          )
          .orderBy("label", "desc"),
      }))
      .run();
    expect(row.names.map((customer) => customer.label)).to.deep.equal([
      "Bob!",
      "Ada!",
    ]);
  });
});
