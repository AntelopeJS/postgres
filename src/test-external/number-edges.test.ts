import { expect } from "chai";
import { Schema } from "@antelopejs/interface-database/schema";

import { WaitForSchemaReady } from "../implementations/database/schema";
import { Trips } from "./received";
import {
  AsOwner,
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

const NIL = "00000000-0000-0000-0000-000000000000";

describe("a value an external column surely holds", () => {
  let proven: Schema<SalesTables>;

  function Insert(row: Row) {
    return Trips(() =>
      proven
        .instance()
        .table("rows")
        .insert(row)
        .run()
        .then(
          () => "stored",
          (error: unknown) => String(error),
        ),
    );
  }

  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    await AsOwner((owner) =>
      owner.query(`CREATE SCHEMA proven;
        CREATE DOMAIN proven.known AS uuid CHECK (VALUE <> '${NIL}');
        CREATE TABLE proven.rows (id int PRIMARY KEY, code varchar(5), total numeric(5,2), huge numeric(210,0), ref uuid, known proven.known);
        GRANT USAGE ON SCHEMA proven TO PUBLIC;
        GRANT ALL ON proven.rows TO PUBLIC`),
    );
    proven = new Schema<SalesTables>("proven", {
      rows: {
        fields: {
          id: "number",
          code: "string",
          total: "number",
          huge: "number",
          ref: "string",
          known: "string",
        },
        indexes: {},
      },
    });
    await WaitForSchemaReady("proven");
  });

  after(() => AsOwner((owner) => owner.query("DROP SCHEMA proven CASCADE")));

  it("is written in one trip", async () => {
    const row = { id: 1, code: "abcde", total: 998.99, huge: 1, ref: NIL };
    expect(await Insert(row)).to.deep.equal({ answer: "stored", trips: 1 });
  });

  for (const [field, value] of [
    ["id", 1.5],
    ["total", 999.995],
    ["huge", 1e210],
    ["total", "abc"],
    ["total", ""],
    ["code", "abcdef"],
    ["known", NIL],
  ] satisfies [string, string | number][]) {
    it(`is not ${JSON.stringify(value)} for ${field}, which is refused naming the field`, async () => {
      const { answer } = await Insert({ id: 2, [field]: value });
      expect(answer).to.contain(`Field 'proven.rows.${field}' cannot hold`);
    });
  }
});
