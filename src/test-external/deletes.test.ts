import { expect } from "chai";
import type { Selection } from "@antelopejs/interface-database";
import type { Schema } from "@antelopejs/interface-database/schema";

import { Overtake } from "../test/overtake";
import {
  REGISTRATION_TIMEOUT_MS,
  RegisterSales,
  type SalesRow,
  type SalesTables,
} from "./sales";

const TABLES = [
  {
    key: "a single-column key",
    table: "w_big",
    ids: ["1", "2", "3"],
    field: "label",
    selected: "old",
    changed: "new",
    written: "done",
    change: "UPDATE sales.w_big SET label = 'new' WHERE id = 1",
  },
  {
    key: "a composite key",
    table: "w_lines",
    ids: ['["1", "1"]', '["1", "2"]', '["1", "3"]'],
    field: "qty",
    selected: 4,
    changed: 5,
    written: 6,
    change: "UPDATE sales.w_lines SET qty = 5 WHERE line_no = 1",
  },
];

let sales: Schema<SalesTables>;

function Rows(table: string) {
  return sales.instance().table(table);
}

describe("an external write that waits for a row another transaction changes", () => {
  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    sales = await RegisterSales();
  });

  for (const each of TABLES) {
    const { key, table, ids, field, selected, changed, written } = each;
    const change = { sql: each.change, params: [] };
    const [first, second, third] = ids;
    const Selected = () =>
      Rows(table).filter((row) => row.key(field).eq(selected));

    async function Left(): Promise<unknown[]> {
      const rows = await Rows(table).orderBy("_id").run();
      return rows.map((row) => [row._id, row[field]]);
    }

    const WRITES = [
      {
        verb: "delete",
        write: (rows: Selection<SalesRow>) => rows.delete().run(),
        rowsOf: () => [],
      },
      {
        verb: "update",
        write: (rows: Selection<SalesRow>) =>
          rows.update({ [field]: written }).run(),
        rowsOf: (...of: string[]) => of.map((id) => [id, written]),
      },
    ];

    for (const { verb, write, rowsOf } of WRITES) {
      describe(`${verb} by ${key}`, () => {
        beforeEach(async () => {
          await Rows(table).delete().run();
          await Rows(table)
            .insert(ids.map((_id) => ({ _id, [field]: selected })))
            .run();
        });

        after(() => Rows(table).delete().run());

        it("leaves a row that left the filters, and does not count it", async () => {
          const count = await Overtake(change, () => write(Selected()));
          expect(await Left()).to.deep.equal([
            [first, changed],
            ...rowsOf(second, third),
          ]);
          expect(count).to.equal(2);
        });

        it("leaves a row that left the filters of a limited selection", async () => {
          const count = await Overtake(change, () =>
            write(Selected().orderBy("_id").slice(0, 2)),
          );
          expect(await Left()).to.deep.equal([
            [first, changed],
            ...rowsOf(second),
            [third, selected],
          ]);
          expect(count).to.equal(1);
        });

        it("writes the rows of a limited selection and no other", async () => {
          const rows = Selected().orderBy("_id").slice(1, 1);
          expect(await write(rows)).to.equal(1);
          expect(await Left()).to.deep.equal([
            [first, selected],
            ...rowsOf(second),
            [third, selected],
          ]);
        });
      });
    }
  }
});
