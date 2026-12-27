const { expect } = require("chai");
const { Schema } = require("@antelopejs/interface-database/schema");

const schema = new Schema("number_text", {
  rows: { fields: { amount: "string", total: "number" }, indexes: {} },
});

const Rows = () => schema.instance("one").table("rows");

describe("a text read as a number", () => {
  before(async () => {
    await Rows().delete().run();
    await Rows()
      .insert([
        { _id: "a", amount: "12", total: 1 },
        { _id: "b", amount: "1e999", total: 1 },
        { _id: "c", amount: "1e-999", total: 1 },
        { _id: "d", amount: "twelve", total: 1 },
      ])
      .run();
  });

  after(() => Rows().delete().run());

  it("is null where its number is out of range, in a column", async () => {
    const amounts = await Rows()
      .orderBy("_id", "asc")
      .map((row) => row.key("amount").mul(1))
      .run();
    expect(amounts).to.deep.equal([12, null, null, null]);
  });

  it("is null where its number is out of range, in a constant", async () => {
    const totals = await Rows()
      .orderBy("_id", "asc")
      .slice(0, 1)
      .map((row) => [row.key("total").mul("1e999"), row.key("total").mul("5")])
      .run();
    expect(totals).to.deep.equal([[null, 5]]);
  });
});
