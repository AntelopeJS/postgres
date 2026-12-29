import { expect } from "chai";
import { QueryStage } from "@antelopejs/interface-database/common";

import { CompileExpression } from "../../implementations/database/expression";
import { ROW_ID } from "./expression-fixture";
import { NewContext, Compile, Guarded } from "./expression-array-fixture";

const MISSING_OPERAND_STAGES = ["arr_index", "arr_includes", "arr_slice"];

describe("array stage dispatch", () => {
  it("names the stage when a required operand is absent", () => {
    for (const name of MISSING_OPERAND_STAGES) {
      expect(() =>
        CompileExpression(
          [QueryStage("arg", undefined, ROW_ID), QueryStage(name)],
          NewContext(),
        ),
      ).to.throw(`'${name}'`);
    }
  });
});

describe("arr_count and arr_empty", () => {
  it("reads a scalar operand as jsonb so the guard nulls it", () => {
    const age = `to_jsonb("t"."age")`;
    expect(Compile((doc) => doc.key("age").count()).sql).to.equal(
      Guarded(age, `((jsonb_array_length(${age}))::double precision)`),
    );
  });
});

describe("arr_includes", () => {
  it("leaves a non-array operand to answer false, since @> cannot raise", () => {
    const age = `to_jsonb("t"."age")`;
    expect(Compile((doc) => doc.key("age").includes("x")).sql).to.equal(
      `(${age} @> jsonb_build_array(to_jsonb(($1::text))))`,
    );
  });
});
