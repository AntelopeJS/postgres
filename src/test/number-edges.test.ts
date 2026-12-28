import { expect } from "chai";
import type { ValueProxy } from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { Query } from "../connection";
import { TableReference } from "../implementations/database/identifier";
import { WaitForIndexes } from "../implementations/database/schema";

interface Reading {
  _id: string;
  value: number;
}

const SCHEMA_ID = "number_edges";
const INSTANCE = "one";
const PADDING = 12;

interface Edge {
  _id: string;
  value: number;
  at: Date | number;
  extra?: { k: null } | null;
  ["__proto__"]?: { polluted: number };
}

const DEFINITION: SchemaDefinition = {
  readings: { fields: { value: "number" }, indexes: {} },
  unspelled: { fields: { value: "number" }, indexes: {} },
  edges: { fields: { value: "number", at: "date" }, indexes: {} },
};

const PLUCKED: (keyof Edge)[] = ["value", "extra", "at"];
const DOCUMENT_KEYS = ["at", "extra", "value"];
const AFTER_9999 = new Date(Date.UTC(10000, 0, 1));

/** Rows the test then gives a `-0` and an infinite date, which no write spells. */
const EDGES: Edge[] = [
  { _id: "0", value: 1, at: new Date(0), extra: null },
  { _id: "1", value: 2, at: new Date(0) },
  Object.defineProperty(
    { _id: "2", value: 3, at: AFTER_9999, extra: { k: null } },
    "__proto__",
    { value: { polluted: 1 }, enumerable: true },
  ),
];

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

const schema = new Schema<{
  readings: Reading;
  unspelled: Reading;
  edges: Edge;
}>(SCHEMA_ID, DEFINITION);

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

function Edges() {
  return schema.instance(INSTANCE).table("edges").orderBy("_id");
}

/** The whole row restricted to the plucked keys, with `-0` read as the `0` a document spells. */
function Restricted(row: Edge): Partial<Edge> {
  const restricted: Partial<Edge> = {
    at: row.at,
    value: Object.is(row.value, -0) ? 0 : row.value,
  };
  if (Object.hasOwn(row, "extra")) {
    restricted.extra = row.extra;
  }
  return restricted;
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
    await schema.instance(INSTANCE).table("edges").insert(EDGES).run();
    const edges = TableReference(SCHEMA_ID, "edges");
    await Query(`UPDATE ${edges} SET value = '-0' WHERE _id = '0'`);
    await Query(`UPDATE ${edges} SET at = 'infinity' WHERE _id = '1'`);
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

  it("plucks what the whole row holds, in the key order of a document, read whole, by get or by nth", async () => {
    const rows = await Edges().run();
    const plucked = await Edges()
      .pluck(...PLUCKED)
      .run();
    const got = await schema
      .instance(INSTANCE)
      .table("edges")
      .get("1")
      .pluck(...PLUCKED)
      .run();
    const nth = await Edges()
      .pluck(...PLUCKED)
      .nth(2)
      .run();
    expect(plucked).to.deep.equal(rows.map(Restricted));
    expect([got, nth]).to.deep.equal([rows[1], rows[2]].map(Restricted));
    expect(Object.keys(plucked[0])).to.deep.equal(DOCUMENT_KEYS);
  });

  it("plucks a key named __proto__ as a key of its own, not as the prototype", async () => {
    const plucked = await Edges().pluck("__proto__", "value").nth(2).run();
    expect(plucked && Object.getPrototypeOf(plucked)).to.equal(
      Object.prototype,
    );
    expect(plucked && Object.hasOwn(plucked, "__proto__")).to.equal(true);
  });
});
