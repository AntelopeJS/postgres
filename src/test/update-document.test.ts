import { expect } from "chai";
import { Schema } from "@antelopejs/interface-database/schema";

interface Document {
  _id: string;
  stage?: string;
  args?: unknown[];
  meta?: { a?: number; b?: number };
}

interface Tables {
  records: Document;
}

const schema = new Schema<Tables>("update_document", {
  records: { fields: { stage: "string" }, indexes: {} },
});
const table = schema.instance("tenant").table("records");
const ID = "one";
const OTHER = "two";

describe("update given a document shaped like a recorded lambda", () => {
  beforeEach(async () => {
    await table.delete().run();
  });

  it("writes a document holding stage func and an args pair as a document", async () => {
    await table.insert({ _id: ID, stage: "before" }).run();
    await table
      .get(ID)
      .update({ stage: "func", args: [[1, 2], "x"] })
      .run();
    expect(await table.get(ID).run()).to.deep.include({
      stage: "func",
      args: [[1, 2], "x"],
    });
  });
});

describe("update given a function that returns a list", () => {
  it("leaves the row as it is, even when an item is the name of a field", async () => {
    await table.delete().run();
    await table.insert({ _id: ID, stage: "before", args: ["stage"] }).run();
    await table
      .get(ID)
      .update((row) => row.key("args").cast<Pick<Document, "stage">>())
      .run();
    expect(await table.get(ID).run()).to.deep.include({
      stage: "before",
      args: ["stage"],
    });
  });
});

describe("insert with conflict update given a field set to undefined", () => {
  beforeEach(async () => {
    await table.delete().run();
    await table
      .insert([
        { _id: ID, stage: "before", args: ["x"], meta: { a: 1, b: 2 } },
        { _id: OTHER, stage: "before", args: ["x"] },
      ])
      .run();
  });

  it("clears a declared field and an undeclared one, and keeps those left out", async () => {
    await table
      .insert(
        { _id: ID, stage: undefined, args: undefined },
        { conflict: "update" },
      )
      .run();
    const stored = await table.get(ID).run();
    expect(stored.stage ?? null).to.equal(null);
    expect(stored.args ?? null).to.equal(null);
    expect(stored.meta).to.deep.equal({ a: 1, b: 2 });
  });

  it("clears a nested field", async () => {
    await table
      .insert({ _id: ID, meta: { a: undefined, b: 3 } }, { conflict: "update" })
      .run();
    const stored = await table.get(ID).run();
    expect(stored.meta).to.deep.equal({ b: 3 });
    expect(stored.stage).to.equal("before");
  });

  it("clears only what each row of a batch sets to undefined", async () => {
    await table
      .insert(
        [
          { _id: ID, stage: undefined },
          { _id: OTHER, args: undefined },
        ],
        { conflict: "update" },
      )
      .run();
    const first = await table.get(ID).run();
    const second = await table.get(OTHER).run();
    expect([first.stage ?? null, first.args]).to.deep.equal([null, ["x"]]);
    expect([second.stage, second.args ?? null]).to.deep.equal(["before", null]);
  });
});
