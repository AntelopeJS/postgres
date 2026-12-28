const { expect } = require("chai");
const { Schema } = require("@antelopejs/interface-database/schema");

const schema = new Schema("read_after_record", {
  rows: { fields: { name: "string", total: "number" }, indexes: {} },
});

const Rows = () => schema.instance("one").table("rows");

describe("a filter after a map that builds a record", () => {
  before(async () => {
    await Rows().delete().run();
    await Rows()
      .insert([
        { _id: "a", name: "b", total: 1 },
        { _id: "b", name: "a", total: 2 },
      ])
      .run();
  });

  after(() => Rows().delete().run());

  it("reads a member that shadows a field as mapped, and a field it does not carry as absent", async () => {
    const rows = await Rows()
      .map((row) => ({ name: row.key("_id") }))
      .filter((row) =>
        row
          .key("name")
          .eq("a")
          .and(row.key("total").default("absent").eq("absent")),
      )
      .run();
    expect(rows).to.deep.equal([{ name: "a" }]);
  });

  it("reads a negative zero as text as the document writes it, after a record and after a merge", async () => {
    const counts = await Promise.all([
      Rows()
        .map((row) => ({ zero: row.key("total").mul(0).mul(-1) }))
        .filter((row) => row.key("zero").concat("").eq("0"))
        .count()
        .run(),
      Rows()
        .map((row) => row.merge({ zero: row.key("total").mul(0).mul(-1) }))
        .filter((row) => row.key("zero").concat("").eq("0"))
        .count()
        .run(),
    ]);
    expect(counts).to.deep.equal([2, 2]);
  });
});
