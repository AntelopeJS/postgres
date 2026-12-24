import { expect } from "chai";
import { Schema } from "@antelopejs/interface-database/schema";

const SCHEMA_ID = "wide_json";
const INSTANCE = "one";
/** One more than the pairs that fit in the hundred arguments PostgreSQL lets one call take. */
const PAST_ONE_CALL = 51;

type Wide = Record<string, number>;

type Json = string | number | null | Date | Json[] | { [key: string]: Json };

interface Event {
  _id: string;
  data: Json;
  [undeclared: string]: Json;
}

type Form = Record<string, string | undefined>;

function Named<Value>(
  count: number,
  value: (index: number) => Value,
): Record<string, Value> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`key${index}`, value(index)]),
  );
}

function Keys(count: number): Wide {
  return Named(count, (index) => index);
}

const schema = new Schema<{ events: Event; forms: Form }>(SCHEMA_ID, {
  events: { fields: { data: "object" }, indexes: {} },
  forms: { fields: Named(PAST_ONE_CALL, () => "string" as const), indexes: {} },
});

function Table<Name extends "events" | "forms">(name: Name) {
  return schema.instance(INSTANCE).table(name);
}

async function ReadBack(data: Json): Promise<Json | undefined> {
  await Table("events").insert({ _id: "event", data }).run();
  const row = await Table("events").get("event").run();
  return row?.data;
}

describe("a json value too wide for one function call", () => {
  before(async () => {
    await schema.createInstance(INSTANCE).run();
  });

  afterEach(async () => {
    await Table("events").delete().run();
  });

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
  });

  for (const count of [50, PAST_ONE_CALL, 200]) {
    it(`reads back an object of ${count} keys as it was inserted`, async () => {
      expect(await ReadBack(Keys(count))).to.deep.equal(Keys(count));
    });
  }

  it("reads back a nested object, and the nulls in it, as it was inserted", async () => {
    const data = {
      ...Keys(PAST_ONE_CALL),
      empty: null,
      inner: { ...Keys(200), empty: null, list: [Keys(PAST_ONE_CALL)] },
    };
    expect(await ReadBack(data)).to.deep.equal(data);
  });

  it("reads back a list of 101 records that hold a date, in its order", async () => {
    const list = Array.from({ length: 101 }, (_, index) => ({
      index,
      at: new Date(index),
    }));
    const read = await ReadBack(list);
    expect(read).to.be.an("array").with.length(list.length);
    expect(read).to.have.nested.property("[0].index", 0);
    expect(read).to.have.nested.property("[100].index", 100);
  });

  it("reads back a document of 51 undeclared keys", async () => {
    await Table("events")
      .insert({ _id: "event", data: null, ...Keys(PAST_ONE_CALL) })
      .run();
    expect(await Table("events").get("event").run()).to.include(
      Keys(PAST_ONE_CALL),
    );
  });

  it("computes on a document of 51 declared fields", async () => {
    const form = Named(PAST_ONE_CALL, (index) => `value ${index}`);
    await Table("forms")
      .insert({ _id: "form", ...form })
      .run();
    const [merged] = await Table("forms")
      .map((row) => row.merge({ added: "yes" }))
      .run();
    expect(merged).to.include({ ...form, added: "yes" });
  });
});
