import { expect } from "chai";
import { Schema } from "@antelopejs/interface-database/schema";

const SCHEMA_ID = "array_slice";
const INSTANCE = "one";

interface Row {
  _id: string;
  tags: string[];
}

const LISTS: Row[] = [
  { _id: "a", tags: ["a", "b", "c"] },
  { _id: "b", tags: ["a"] },
  { _id: "c", tags: [] },
];

const BOUNDS: [start: number, end?: number][] = [
  [0],
  [0, 0],
  [0, 1],
  [2, 2],
  [1, 10],
  [0.5, 2.5],
  [1.5, 2.5],
  [-1],
  [-3],
  [-9],
  [-1.5],
  [0, -1],
  [1, -1],
  [-2, -1],
  [-1, -2],
  [0, -9],
];

const schema = new Schema<{ rows: Row }>(SCHEMA_ID, {
  rows: { fields: { tags: "string[]" }, indexes: {} },
});

describe("a slice of a list field", () => {
  const rows = schema.instance(INSTANCE).table("rows");

  before(async () => {
    await schema.createInstance(INSTANCE).run();
    await rows.insert(LISTS).run();
  });

  after(() => schema.destroyInstance(INSTANCE).run());

  for (const [start, end] of BOUNDS) {
    it(`keeps what Array.prototype.slice(${start}, ${end}) keeps`, async () => {
      const kept = await rows
        .orderBy("_id")
        .map((row) => row.key("tags").slice(start, end))
        .run();
      expect(kept).to.deep.equal(
        LISTS.map((row) => row.tags.slice(start, end)),
      );
    });
  }
});
