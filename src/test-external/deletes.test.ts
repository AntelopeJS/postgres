import { expect } from "chai";
import type { Selection } from "@antelopejs/interface-database";
import type { Schema } from "@antelopejs/interface-database/schema";

import { AcquireClient } from "../connection";
import { CancelledAfter } from "../test/cancel";
import { Overtake } from "../test/overtake";
import {
  AsOwner,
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

        it("leaves a row that left a filter after a limit", async () => {
          const count = await Overtake(change, () =>
            write(
              Rows(table)
                .orderBy("_id")
                .slice(0, 2)
                .filter((row) => row.key(field).eq(selected)),
            ),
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

describe("an external write whose rows the statistics do not count", () => {
  const ROWS = 18_000;
  const LIMIT_MS = 10_000;

  const Old = (rows: Selection<SalesRow>) =>
    rows.filter((row) => row.key("label").eq("old"));

  const SELECTIONS = {
    "a filter after a limit": () => Old(Rows("w_big").slice(0, ROWS)),
    "a limit after a filter": () =>
      Old(Rows("w_big")).orderBy("_id").slice(0, ROWS),
  };

  const WRITES = {
    delete: (rows: Selection<SalesRow>) => rows.delete(),
    update: (rows: Selection<SalesRow>) => rows.update({ label: "done" }),
  };

  async function VacuumBeforeCommit(): Promise<void> {
    const writer = await AcquireClient();
    try {
      await writer.query("BEGIN");
      await writer.query(
        `INSERT INTO sales.w_big SELECT n, CASE WHEN n % 2 = 0 THEN 'old' ELSE 'new' END FROM generate_series(1, ${ROWS}) AS n`,
      );
      await AsOwner((owner) => owner.query("VACUUM ANALYZE sales.w_big"));
      await writer.query("COMMIT");
    } finally {
      writer.release();
    }
  }

  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    sales = await RegisterSales();
  });

  beforeEach(async () => {
    await AsOwner((owner) => owner.query("TRUNCATE sales.w_big"));
    await VacuumBeforeCommit();
  });

  after(() => Rows("w_big").delete().run());

  for (const [verb, write] of Object.entries(WRITES)) {
    for (const [name, select] of Object.entries(SELECTIONS)) {
      it(`${verb}s the rows of ${name} in under ${LIMIT_MS} ms`, async () => {
        const run = () => write(select()).run();
        expect(await CancelledAfter(LIMIT_MS, run)).to.equal(ROWS / 2);
        expect(await Old(Rows("w_big")).count().run()).to.equal(0);
        expect(await Rows("w_big").count().run()).to.equal(
          verb === "delete" ? ROWS / 2 : ROWS,
        );
      }).timeout(60_000);
    }
  }
});
