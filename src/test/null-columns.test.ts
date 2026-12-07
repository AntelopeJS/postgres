import { expect } from "chai";
import { Schema } from "@antelopejs/interface-database/schema";

interface Document {
  _id: string;
  userId?: string | null;
  score?: number | null;
}

interface Tables {
  rows: Document;
}

const schema = new Schema<Tables>("null_columns", {
  rows: { fields: { userId: "string", score: "number" }, indexes: {} },
});
const table = schema.instance("tenant").table("rows");

describe("a declared column stored as NULL", () => {
  beforeEach(async () => {
    await table.delete().run();
  });

  it("reads back as null, not as an absent key", async () => {
    await table.insert({ _id: "a", userId: null, score: null }).run();
    const row = await table.get("a").run();
    expect(row).to.have.property("userId", null);
    expect(row).to.have.property("score", null);
  });

  it("reads a field never written as null, since the column cannot tell the two apart", async () => {
    await table.insert({ _id: "b" }).run();
    const row = await table.get("b").run();
    expect(row).to.have.property("userId", null);
  });
});
