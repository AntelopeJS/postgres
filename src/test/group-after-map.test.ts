import { expect } from "chai";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { WaitForIndexes } from "../implementations/database/schema";

interface Reading {
  _id: string;
  city: string;
  value?: number;
  meta?: string | null;
  note?: string;
}

interface Tables {
  readings: Reading;
}

const SCHEMA_ID = "group_after_map";
const INSTANCE = "one";

const DEFINITION: SchemaDefinition = {
  readings: {
    fields: { city: "string", value: "number" },
    indexes: {},
  },
};

const READINGS: Reading[] = [
  { _id: "1", city: "liege", value: 0, meta: null },
  { _id: "2", city: "Liege", value: 4 },
  { _id: "3", city: "liège", value: 6, meta: "x" },
  { _id: "4", city: "liege", value: Number.POSITIVE_INFINITY, meta: "x" },
  { _id: "5", city: "Liege", value: 1, note: "kept" },
];

let schema: Schema<Tables>;

function Readings() {
  return schema.instance(INSTANCE).table("readings");
}

describe("a group after a map that returns a record", () => {
  before(async () => {
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(INSTANCE).run();
    await Readings().insert(READINGS).run();
  });

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
  });

  it("groups a stored null with a missing value, inside a list of keys", async () => {
    const groups = await Readings()
      .map((row) => ({ key: [row.key("meta"), row.key("value").gt(3)] }))
      .group("key", (rows, key) => ({ key, count: rows.count() }))
      .run();
    expect(groups).to.have.deep.members([
      { key: [null, false], count: 2 },
      { key: [null, true], count: 1 },
      { key: ["x", true], count: 2 },
    ]);
  });

  it("answers 0 rather than -0 for a computed key", async () => {
    const keys = await Readings()
      .filter((row) => row.key("value").eq(0))
      .map((row) => ({ negated: row.key("value").mul(-1) }))
      .group("negated", (_rows, negated) => negated)
      .run();
    expect(keys.map((key) => Object.is(key, 0))).to.deep.equal([true]);
  });

  it("leaves a number json cannot hold out of the figures", async () => {
    const figures = await Readings()
      .map((row) => ({ city: row.key("city"), value: row.key("value") }))
      .group("city", (rows, city) => ({
        city,
        sum: rows.sum("value"),
        max: rows.max("value"),
      }))
      .run();
    expect(figures).to.have.deep.members([
      { city: "liege", sum: 0, max: 0 },
      { city: "Liege", sum: 5, max: 4 },
      { city: "liège", sum: 6, max: 6 },
    ]);
  });

  it("runs when the group reads no member that binds a value", async () => {
    const counts = await Readings()
      .map((row) => ({
        city: row.key("city"),
        unread: row.key("note").default("none"),
      }))
      .group("city", (rows) => rows.count())
      .run();
    expect(counts).to.have.members([2, 2, 1]);
  });
});
