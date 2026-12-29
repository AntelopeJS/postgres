import { expect } from "chai";
import { QueryStage } from "@antelopejs/interface-database/common";

import { Reader, RefusalOf } from "./feeds-fixture";

describe("a change feed's refusals", () => {
  it("keeps the fold's own wording for a stage nothing knows, which is a typo", async () => {
    const { read } = Reader([{}]);
    const message = await RefusalOf(read, QueryStage("filtr"));
    expect(message).to.contain("Unsupported query stage 'filtr'");
    expect(message).to.not.contain("'changes'");
  });
});
