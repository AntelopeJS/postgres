import { expect } from "chai";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { QuoteIdentifier } from "../implementations/database/sql";
import { SchemaName } from "../implementations/database/identifier";
import { WaitForIndexes } from "../implementations/database/schema";
import { Query } from "../connection";

interface Item {
  _id: string;
  sku: string;
  price: number;
  tags: string[];
}

interface Tables {
  items: Item;
}

const SCHEMA_ID = "many_keys";
/** More than the 65,535 parameters that one statement takes. */
const MANY = 70_000;
const LAST = MANY - 1;

const DEFINITION: SchemaDefinition = {
  items: {
    fields: {
      sku: "string",
      price: "number",
      tags: "string[]",
    },
    indexes: {
      sku: {},
      price: {},
      tags: { multi: true },
      skuPrice: { fields: ["sku", "price"] },
    },
  },
};

const ITEMS: Item[] = [0, 1, LAST].map((n) => ({
  _id: `id${n}`,
  sku: `sku${n}`,
  price: n,
  tags: [`tag${n}`, "common"],
}));

const FIRST_AND_LAST = ["id0", `id${LAST}`];

function Keys<T>(keyAt: (position: number) => T): T[] {
  return Array.from({ length: MANY }, (_, position) => keyAt(position));
}

/** The position itself, or for the second item one that no row holds. */
function Missing(position: number): number {
  return position === 1 ? MANY : position;
}

describe("getAll with more keys than a statement takes parameters", () => {
  let schema: Schema<Tables>;

  function Items() {
    return schema.instance("one").table("items");
  }

  async function Found(
    ...args: Parameters<ReturnType<typeof Items>["getAll"]>
  ): Promise<string[]> {
    const rows = await Items()
      .getAll(...args)
      .run();
    return rows.map((row) => row._id).sort();
  }

  before(async () => {
    await Query(
      `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
    );
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance("one").run();
    await Items().insert(ITEMS).run();
  });

  after(() => schema.destroyInstance("one").run());

  it("answers the rows of the keys, by _id and by the index of a number", async () => {
    expect(await Found(Keys((n) => `id${Missing(n)}`))).to.deep.equal(
      FIRST_AND_LAST,
    );
    expect(await Found(Keys(Missing), "price")).to.deep.equal(FIRST_AND_LAST);
  });

  it("matches every field of a compound key, and not each field on its own", async () => {
    const keys = Keys((n) => [`sku${n}`, n === 1 ? 0 : n]);
    expect(await Found(keys, "skuPrice")).to.deep.equal(FIRST_AND_LAST);
  });

  it("matches a list field that holds one of the keys, once however many it holds", async () => {
    const keys = Keys((n) => (n === 1 ? "common" : `tag${n}`));
    expect(await Found(keys, "tags")).to.deep.equal(
      ITEMS.map((item) => item._id).sort(),
    );
  });

  it("reads each key as a short list does, in a list of several types", async () => {
    const short = [false, String(LAST), "not a number"];
    const long = Keys<string | number | boolean>((n) => short[n] ?? MANY + n);
    const found = await Found(long, "price");
    expect(found).to.deep.equal(await Found(short, "price"));
    expect(found).to.include(`id${LAST}`);
  });

  it("deletes only the rows of the keys", async () => {
    const keys = Keys((n) => `other${n}`);
    keys[LAST] = "id1";
    expect(await Items().getAll(keys).delete().run()).to.equal(1);
    const left = await Items().run();
    expect(left.map((row) => row._id).sort()).to.deep.equal(FIRST_AND_LAST);
  });
});
