import { expect } from "chai";
import type { Schema } from "@antelopejs/interface-database/schema";

import {
  Native,
  REGISTRATION_TIMEOUT_MS,
  RegisterSales,
  type SalesRow as Row,
  type SalesTables,
} from "./sales";

let sales: Schema<SalesTables>;

function Table(tableId: string) {
  return sales.instance().table(tableId);
}

async function Reset(): Promise<void> {
  await Native("DELETE FROM sales.w_accounts");
  await Native("DELETE FROM sales.w_lines");
}

describe("numbers at the edge of what an external column holds", () => {
  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    sales = await RegisterSales();
    await Reset();
  });

  after(Reset);

  it("writes the smallest value of an integer type", async () => {
    await Table("w_lines")
      .insert({ order_id: 1, line_no: 1, qty: -(2 ** 31) })
      .run();
    await Table("w_accounts")
      .insert({ code: "n1", big: -(2 ** 63) })
      .run();
    const [stored] = await Native<Row>(
      "SELECT (SELECT qty::text FROM sales.w_lines) AS qty, (SELECT big::text FROM sales.w_accounts) AS big",
    );
    expect(stored).to.deep.equal({
      qty: "-2147483648",
      big: "-9223372036854775808",
    });
  });

  it("matches a real by the value it was written as, and none by a number no real holds", async () => {
    await Table("w_accounts").insert({ code: "n2", rating: 0.1 }).run();
    const matching = (rating: number) =>
      Table("w_accounts")
        .filter((row) => row.key("rating").eq(rating))
        .count()
        .run();
    expect(await matching(0.1)).to.equal(1);
    expect(await matching(1e300)).to.equal(0);
    expect(await matching(1e-300)).to.equal(0);
  });
});
