import { expect } from "chai";
import { QueryStage } from "@antelopejs/interface-database/common";

import { ApplyRaw, Occurrences, Root, Sql } from "./pipeline-fixture";

describe("the pluck stage", () => {
  it("rejects a field list that is not a list of names", () => {
    expect(() => ApplyRaw([QueryStage("pluck", undefined, [1])])).to.throw(
      "Stage 'pluck' requires a list of field names",
    );
  });
});

describe("the without stage", () => {
  it("rejects a field list that is not a list of names", () => {
    expect(() => ApplyRaw([QueryStage("without", undefined, [2])])).to.throw(
      "Stage 'without' requires a list of field names",
    );
  });
});

describe("a filter after a map that builds a record", () => {
  const RECORD = `jsonb_build_object('label', to_jsonb("t0"."name"))`;
  const Mapped = () => Root().map((doc) => ({ label: doc.key("name") }));

  it("builds the record's document once, for a predicate that reads it whole", () => {
    const sql = Sql(Mapped().filter((row) => row.hasfields("label")));
    expect(Occurrences(sql, RECORD)).to.equal(1);
  });

  it("reads a key the record lacks as absent, in the select that builds it", () => {
    const sql = Sql(
      Mapped().filter((row) =>
        row.key("age").eq(1).or(row.key("age").eq(2)).or(row.key("age").eq(3)),
      ),
    );
    expect(Occurrences(sql, RECORD)).to.equal(1);
    expect(Occurrences(sql, "SELECT")).to.equal(1);
  });
});
