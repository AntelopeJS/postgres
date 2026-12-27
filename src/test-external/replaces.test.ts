import { expect } from "chai";
import type { Schema } from "@antelopejs/interface-database/schema";

import {
  Native,
  REGISTRATION_TIMEOUT_MS,
  RegisterSales,
  type SalesRow,
  type SalesTables,
} from "./sales";

let sales: Schema<SalesTables>;

function Account(id: string) {
  return sales.instance().table("w_accounts").get(id);
}

async function Seeded(code: string): Promise<string> {
  const [row] = await Native<{ id: string }>(
    "INSERT INTO sales.w_accounts (code, status) VALUES ($1, 'active') RETURNING id::text AS id",
    [code],
  );
  return row.id;
}

async function Stored(id: string): Promise<SalesRow> {
  const [row] = await Native<SalesRow>(
    "SELECT email, code, upper_code, status::text AS status FROM sales.w_accounts WHERE id = $1",
    [id],
  );
  return row;
}

describe("replacing a row of an external relation", () => {
  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    sales = await RegisterSales();
    await Native("DELETE FROM sales.w_items");
    await Native("DELETE FROM sales.w_accounts");
  });

  it("clears a silent field and leaves the generated column to the database", async () => {
    const id = await Seeded("r5");
    await Native("UPDATE sales.w_accounts SET email = 'a@b.c' WHERE id = $1", [
      id,
    ]);
    expect(await Account(id).replace({ code: "r5b" }).run()).to.equal(1);
    expect(await Stored(id)).to.deep.equal({
      email: null,
      code: "r5b",
      upper_code: "R5B",
      status: "lead",
    });
  });

  it("sends a silent field back to its DEFAULT when every given value is unchanged", async () => {
    const id = await Seeded("r6");
    expect(await Account(id).replace({ code: "r6" }).run()).to.equal(1);
    expect(await Stored(id)).to.deep.equal({
      email: null,
      code: "r6",
      upper_code: "R6",
      status: "lead",
    });
  });
});
