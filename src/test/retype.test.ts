import { expect } from "chai";
import { Schema } from "@antelopejs/interface-database/schema";

import { GetOptions } from "../config";
import { Query } from "../connection";
import { QuoteIdentifier } from "../implementations/database/sql";
import { SchemaName } from "../implementations/database/identifier";
import { WaitForIndexes } from "../implementations/database/schema";

type Stored = string | number | null | Record<string, number>;

interface Tables {
  items: { _id?: string; value: Stored };
}

const SCHEMA = "retyped";

async function Declared(type: "object" | "string" | "number") {
  const schema = new Schema<Tables>(SCHEMA, {
    items: { fields: { value: type }, indexes: {} },
  });
  await WaitForIndexes(SCHEMA);
  return schema;
}

function Items(schema: Schema<Tables>) {
  return schema.instance("one").table("items");
}

describe("a column whose declared type changes under destructive migrations", () => {
  const { migrations } = GetOptions();

  beforeEach(async () => {
    GetOptions().migrations = "destructive";
    await Query(
      `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA))} CASCADE`,
    );
  });

  afterEach(() => {
    GetOptions().migrations = migrations;
  });

  it("keeps a json string as its own text, without the quotes of its json spelling", async () => {
    const values: Stored[] = ["hello", 'say "hi"', 5, { a: 1 }, null];
    const before = await Declared("object");
    await Items(before)
      .insert(values.map((value, at) => ({ _id: String(at), value })))
      .run();

    const after = await Declared("string");
    const rows = await Items(after).orderBy("_id").run();
    expect(rows.map((row) => row.value)).to.deep.equal([
      "hello",
      'say "hi"',
      "5",
      '{"a": 1}',
      null,
    ]);
  });

  it("reads a json string that spells a number as that number", async () => {
    const before = await Declared("object");
    await Items(before).insert({ _id: "1", value: "42.5" }).run();

    const after = await Declared("number");
    const row = await Items(after).get("1").run();
    expect(row?.value).to.equal(42.5);
  });
});
