import { expect } from "chai";
import type { ValueProxy } from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { WaitForIndexes } from "../implementations/database/schema";

interface Reading {
  _id: string;
  value: number;
}

const SCHEMA_ID = "number_edges";
const INSTANCE = "one";
const PADDING = 12;

const DEFINITION: SchemaDefinition = {
  readings: { fields: { value: "number" }, indexes: {} },
  unspelled: { fields: { value: "number" }, indexes: {} },
};

const VALUES = [
  0.49999999999999994,
  -0.49999999999999994,
  0.5,
  -0.5,
  1.4999999999999998,
  2.5,
  -2.5,
  -2.5000000000000004,
  2 ** 52 - 0.5,
  2 ** 52 + 1,
  -(2 ** 52) - 1,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
];

const READINGS: Reading[] = VALUES.map((value, index) => ({
  _id: String(index).padStart(2, "0"),
  value,
}));

/** The numbers that json has no spelling for. */
const UNSPELLED = [Number.NaN, Infinity, -Infinity];

const schema = new Schema<{ readings: Reading; unspelled: Reading }>(
  SCHEMA_ID,
  DEFINITION,
);

function Readings() {
  return schema.instance(INSTANCE).table("readings").orderBy("_id");
}

/** Work that PostgreSQL costs above a doubling, so that it would test the doubling first. */
function DearerThanDoubling(id: ValueProxy<string>): ValueProxy<string> {
  return Array.from({ length: PADDING }).reduce<ValueProxy<string>>(
    (padded) => padded.concat("!"),
    id,
  );
}

function Unspelled() {
  return schema.instance(INSTANCE).table("unspelled").orderBy("_id");
}

describe("numbers at the edge of what a double or json holds", () => {
  before(async () => {
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(INSTANCE).run();
    await schema.instance(INSTANCE).table("readings").insert(READINGS).run();
    await schema
      .instance(INSTANCE)
      .table("unspelled")
      .insert(UNSPELLED.map((value, _id) => ({ _id: String(_id), value })))
      .run();
  });

  after(() => schema.destroyInstance(INSTANCE).run());

  it("rounds as Math.round does, where adding a half first loses the last digit", async () => {
    const rounded = await Readings()
      .map((row) => row.key("value").round())
      .run();
    expect(rounded).to.deep.equal(VALUES.map((value) => Math.round(value) + 0));
  });

  it("starts a slice at the first row where its offset is NaN, as an array does", async () => {
    const sliced = await Readings().slice(Number.NaN, 2).run();
    expect(sliced).to.have.length(2);
    expect(sliced.map((row) => row._id)).to.deep.equal(["00", "01"]);
  });

  it("answers the first row for nth(NaN)", async () => {
    expect((await Readings().nth(Number.NaN).run())?._id).to.equal("00");
  });

  it("computes a member only for the rows that every filter after the map kept", async () => {
    const kept = await Readings()
      .map((row) => row.merge({ doubled: row.key("value").mul(2) }))
      .filter((row) =>
        DearerThanDoubling(row.key("_id")).eq(`05${"!".repeat(PADDING)}`),
      )
      .filter((row) => row.key("doubled").gt(4))
      .map((row) => row.merge({ quadrupled: row.key("doubled").mul(2) }))
      .filter((row) => row.key("quadrupled").gt(9))
      .run();
    expect(kept.map((row) => row.quadrupled)).to.deep.equal([10]);
  });

  it("answers a stored NaN or infinity as the same number in every document", async () => {
    const documents = await Unspelled().run();
    const built = await Unspelled()
      .map((row) => ({ value: row.key("value") }))
      .run();
    const plucked = await Unspelled().pluck("value").run();
    const merged = await Unspelled()
      .map((row) => row.merge({ more: 1 }))
      .run();
    const nested = await Unspelled()
      .map((row) => ({ row }))
      .run();
    for (const rows of [
      documents,
      built,
      plucked,
      merged,
      nested.map(({ row }) => row),
    ]) {
      expect(rows.map(({ value }) => value)).to.deep.equal(UNSPELLED);
    }
  });
});
