import { expect } from "chai";
import type { Stream } from "@antelopejs/interface-database";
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

interface Entry {
  _id: string;
  team: string;
  amount: number;
  code?: string | number;
  detail?: unknown;
  rank?: number | string | null;
  reason?: string;
}

interface Team {
  _id: string;
  label: string;
}

interface Tables {
  sales: Entry;
  refunds: Entry;
  teams: Team;
}

const SCHEMA_ID = "union_columns";
const SMALL = "small";
const LARGE = "large";
const UNBOUNDED = "unbounded";
const LARGE_ROWS = 2000;
const TEAMS = 20;
const PAGE = 5;
const MOST_COST_RATIO = 2;

const SALE_FIELDS = {
  team: "string",
  amount: "number",
  code: "string",
  detail: "object",
} as const;

const REFUND_FIELDS = {
  team: "string",
  amount: "number",
  code: "number",
  detail: "number",
  reason: "string",
} as const;

const BEFORE_RANK: SchemaDefinition = {
  sales: { fields: SALE_FIELDS, indexes: {} },
  refunds: { fields: REFUND_FIELDS, indexes: {} },
  teams: { fields: { label: "string" }, indexes: {} },
};

const WITH_RANK: SchemaDefinition = {
  ...BEFORE_RANK,
  sales: { fields: { ...SALE_FIELDS, rank: "number" }, indexes: {} },
};

const SALES: Entry[] = [
  { _id: "s1", team: "t1", amount: 3, code: "7", detail: { x: 1 }, rank: 5 },
  { _id: "s2", team: "t2", amount: 1, code: "8", rank: "first" },
  { _id: "s3", team: "t1", amount: 2, reason: "late" },
  { _id: "both", team: "t2", amount: 9, rank: 6 },
];

const REFUNDS: Entry[] = [
  { _id: "r1", team: "t1", amount: 4, code: 7, detail: 12, reason: "late" },
  { _id: "r2", team: "t3", amount: 1, rank: 8 },
  { _id: "both", team: "t2", amount: 9, rank: 6 },
];

let schema: Schema<Tables>;

function Table<K extends keyof Tables>(table: K, instance = SMALL) {
  return schema.instance(instance).table(table);
}

function Entries(instance = SMALL): Stream<Entry> {
  return Table("sales", instance).union(Table("refunds", instance));
}

function Ids(rows: { _id: string }[]): string[] {
  return rows.map((row) => row._id).sort();
}

async function Converge(definition: SchemaDefinition): Promise<void> {
  schema = new Schema<Tables>(SCHEMA_ID, definition);
  await Schemas.register(SCHEMA_ID, definition);
  await WaitForIndexes(SCHEMA_ID);
}

function LargeRows(prefix: string): Entry[] {
  return Array.from({ length: LARGE_ROWS }, (_, n) => ({
    _id: `${prefix}${n}`,
    team: `t${n % TEAMS}`,
    amount: n,
  }));
}

/**
 * Leaves the text `rank` of one sale in its overflow document, as the number column declared later
 * cannot hold it, and then ranks that sale in the column alone, as a row that version 0.4.15 updated
 * is: its row answers the text, and its column holds 2.
 */
async function SeedTables(): Promise<void> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
  );
  await Converge(BEFORE_RANK);
  await schema.createInstance(SMALL).run();
  await schema.createInstance(LARGE).run();
  await schema.createInstance(UNBOUNDED).run();
  await Table("sales").insert(SALES).run();
  await Table("refunds").insert(REFUNDS).run();
  await Table("teams").insert({ _id: "t1", label: "One" }).run();
  await Converge(WITH_RANK);
  await Query(
    `UPDATE ${QualifiedName(SchemaName(SCHEMA_ID), "sales")} SET rank = 2 WHERE _id = 's2'`,
  );
  await Table("sales", LARGE).insert(LargeRows("s")).run();
  await Table("refunds", LARGE).insert(LargeRows("r")).run();
  await Table("teams", LARGE)
    .insert(
      Array.from({ length: TEAMS }, (_, n) => ({
        _id: `t${n}`,
        label: `Team ${n}`,
      })),
    )
    .run();
  for (const table of ["sales", "refunds", "teams"]) {
    await Query(`ANALYZE ${QualifiedName(SchemaName(SCHEMA_ID), table)}`);
  }
}

/** What a reading of the union costs, against the same reading of each side on its own. */
async function CostRatio<T>(
  read: (entries: Stream<Entry>) => Stream<T>,
): Promise<number> {
  const sides =
    (await PlanCost(read(Table("sales", LARGE)))) +
    (await PlanCost(read(Table("refunds", LARGE))));
  return (await PlanCost(read(Entries(LARGE)))) / sides;
}

describe("a union of two tables", () => {
  before(SeedTables);

  after(async () => {
    await schema.destroyInstance(SMALL).run();
    await schema.destroyInstance(LARGE).run();
    await schema.destroyInstance(UNBOUNDED).run();
  });

  it("finds a row by its key at the cost of finding it on each side", async () => {
    const ratio = await CostRatio((entries) =>
      entries.filter((row) => row.key("_id").eq("s7")),
    );
    expect(ratio).to.be.below(MOST_COST_RATIO);
  });

  it("looks up only the rows that a later filter keeps", async () => {
    const ratio = await CostRatio((entries) =>
      entries
        .lookup(Table("teams", LARGE), "team", "_id")
        .map((row) => row.merge({ doubled: row.key("amount").mul(2) }))
        .without("code")
        .filter((row) => row.key("_id").eq("s7")),
    );
    expect(ratio).to.be.below(MOST_COST_RATIO);
  });

  it("looks up the rows of a page alone", async () => {
    const page = Entries(LARGE).orderBy("amount").slice(0, PAGE);
    const cost = await PlanCost(
      page.lookup(Table("teams", LARGE), "team", "_id"),
    );
    expect(cost / (await PlanCost(page))).to.be.below(MOST_COST_RATIO);
  });

  it("compares the value the row answers, where the overflow document still holds the key", async () => {
    const above = await Entries()
      .filter((row) => row.key("rank").gt(1))
      .run();
    expect(Ids(above)).to.deep.equal(["both", "both", "r2", "s1"]);
    expect(await Entries().max("rank").run()).to.equal(8);
    const [ranked] = await Entries()
      .filter((row) => row.key("_id").eq("s2"))
      .run();
    expect(ranked.rank).to.equal("first");
  });

  it("reads a key that the sides declare with different types", async () => {
    const texts = await Entries()
      .filter((row) => row.key("code").eq("7"))
      .run();
    expect(Ids(texts)).to.deep.equal(["s1"]);
    const numbers = await Entries()
      .filter((row) => row.key("code").eq(7))
      .run();
    expect(Ids(numbers)).to.deep.equal(["r1"]);
  });

  it("answers an object that the other side declares as a number", async () => {
    const [sale] = await Entries()
      .filter((row) => row.key("_id").eq("s1"))
      .run();
    expect(sale.detail).to.deep.equal({ x: 1 });
  });

  it("reads a key that only one side declares out of the other's undeclared ones", async () => {
    const late = await Entries()
      .filter((row) => row.key("reason").eq("late"))
      .run();
    expect(Ids(late)).to.deep.equal(["r1", "s3"]);
  });

  it("reads a number that json cannot spell as the null its row answers", async () => {
    await Table("sales", UNBOUNDED)
      .insert([
        { _id: "infinite", team: "t1", amount: Infinity },
        { _id: "unknown", team: "t1", amount: NaN },
        { _id: "finite", team: "t1", amount: 2 },
      ])
      .run();
    const rows = await Entries(UNBOUNDED)
      .filter((row) => row.key("amount").gt(1))
      .run();
    expect(Ids(rows)).to.deep.equal(["finite"]);
    expect(await Entries(UNBOUNDED).sum("amount").run()).to.equal(2);
  });

  it("dedups two equal documents that the sides store differently", async () => {
    const rows = await Entries().distinct().run();
    expect(Ids(rows)).to.deep.equal(["both", "r1", "r2", "s1", "s2", "s3"]);
    const teams = await Entries().distinct().cast<Entry>().pluck("team").run();
    expect(teams).to.have.length(rows.length);
  });

  it("answers null for a union row that an outer join did not match", async () => {
    const rows = await Table("teams")
      .join(
        Entries(),
        (team, entry) => team.key("_id").eq(entry.key("reason")),
        (team, entry) => ({ team: team.key("_id"), entry }),
      )
      .run();
    expect(rows).to.deep.equal([{ team: "t1", entry: null }]);
  });

  it("keeps the order of an earlier sort among the rows that a later one ties", async () => {
    const rows = await Entries().orderBy("amount").orderBy("team").run();
    expect(rows.map((row) => row.amount)).to.deep.equal([2, 3, 4, 1, 9, 9, 1]);
  });
});
