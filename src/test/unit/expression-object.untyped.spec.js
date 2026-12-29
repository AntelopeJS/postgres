import { expect } from "chai";
import { QueryStage } from "@antelopejs/interface-database/common";

import { CompileExpression } from "../../implementations/database/expression";
import { ROW_ID, NewContext } from "./expression-fixture";

const MISSING_OPERAND_STAGES = ["obj_merge", "obj_has"];

describe("object stage dispatch", () => {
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

describe("obj_has", () => {
  it("names the stage when a field name is not a string", () => {
    expect(() =>
      CompileExpression(
        [
          QueryStage("arg", undefined, ROW_ID),
          QueryStage("obj_has", undefined, [5]),
        ],
        NewContext(),
      ),
    ).to.throw(/'obj_has'/);
  });
});
