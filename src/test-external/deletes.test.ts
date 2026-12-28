import { expect } from "chai";
import type { Selection } from "@antelopejs/interface-database";
import type { Schema } from "@antelopejs/interface-database/schema";

import { AcquireClient } from "../connection";
import { CancelledAfter } from "../test/cancel";
import { Overtake } from "../test/overtake";
import {
  AsOwner,
  Native,
  REGISTRATION_TIMEOUT_MS,
  RegisterSales,
  type SalesRow,
  type SalesTables,
} from "./sales";

function SlotId(room: string, seat: string | null): string {
  const id = [room, "2026-01-01 00:00:00.123456+00", seat];
  return `[${id.map((part) => JSON.stringify(part)).join(", ")}]`;
}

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
  {
    key: "a composite key of mixed types",
    table: "w_slots",
    ids: ["1", "2", "3"].map((seat) => SlotId("A1", seat)),
    field: "label",
    selected: "old",
    changed: "new",
    written: "done",
    change: "UPDATE sales.w_slots SET label = 'new' WHERE seat = 1",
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

        it("writes a row that changed and is still selected", async () => {
          const touched = {
            sql: each.change.replace(
              /SET .* WHERE/,
              `SET ${field} = ${field} WHERE`,
            ),
            params: [],
          };
          const count = await Overtake(touched, () =>
            write(Rows(table).orderBy("_id").slice(0, 2)),
          );
          expect(await Left()).to.deep.equal([
            ...rowsOf(first, second),
            [third, selected],
          ]);
          expect(count).to.equal(2);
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

describe("an external write of a row whose unique key holds a null", () => {
  const Slots = () => Rows("w_slots");
  const Old = (rows: Selection<SalesRow>) =>
    rows.filter((row) => row.key("label").eq("old"));

  const SELECTIONS = {
    "a filter after a limit": () => Old(Slots().slice(0, 3)),
    "a limit after a filter": () => Old(Slots()).slice(0, 3),
  };

  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    sales = await RegisterSales();
    await AsOwner((owner) =>
      owner.query("ALTER TABLE sales.w_slots ALTER seat DROP NOT NULL"),
    );
  });

  beforeEach(async () => {
    await Slots().delete().run();
    await Native(
      `INSERT INTO sales.w_slots SELECT room, '2026-01-01 00:00:00.123456+00', seat, label
        FROM (VALUES ('A1', 1, 'new'), ('A1', NULL, 'old'), ('B2', NULL, 'new')) AS slot (room, seat, label)`,
    );
  });

  after(async () => {
    await Slots().delete().run();
    await AsOwner((owner) =>
      owner.query("ALTER TABLE sales.w_slots ALTER seat SET NOT NULL"),
    );
  });

  async function Left(): Promise<unknown[]> {
    const rows = await Slots().orderBy("_id").run();
    return rows.map((row) => [row._id, row.label]);
  }

  for (const [name, select] of Object.entries(SELECTIONS)) {
    it(`deletes that row and no other by ${name}`, async () => {
      expect(await select().delete().run()).to.equal(1);
      expect(await Left()).to.deep.equal([
        [SlotId("A1", "1"), "new"],
        [SlotId("B2", null), "new"],
      ]);
    });

    it(`updates that row and no other by ${name}`, async () => {
      expect(await select().update({ label: "done" }).run()).to.equal(1);
      expect(await Left()).to.deep.equal([
        [SlotId("A1", "1"), "new"],
        [SlotId("A1", null), "done"],
        [SlotId("B2", null), "new"],
      ]);
    });
  }
});

const UNCOUNTED = [
  {
    key: "a single-column key",
    table: "w_big",
    values: "n, CASE WHEN n % 2 = 0 THEN 'old' ELSE 'new' END",
    field: "label",
    old: "old",
    written: "done",
    id: (n: number) => `${n}`,
  },
  {
    key: "a composite key",
    table: "w_lines",
    values: "n, n % 10, CASE WHEN n % 2 = 0 THEN 4 ELSE 5 END",
    field: "qty",
    old: 4,
    written: 6,
    id: (n: number) => `["${n}", "${n % 10}"]`,
  },
];

for (const each of UNCOUNTED) {
  const { key, table, values, field, old, written, id } = each;
  const relation = `sales.${table}`;

  describe(`an external write by ${key} whose rows the statistics do not count`, () => {
    const ROWS = 18_000;
    const LIMIT_MS = 10_000;
    const Keys = (length: number) =>
      Array.from({ length }, (_, index) => id(2 * index + 2));
    const KEYS = Keys(100);
    const MANY_KEYS = Keys(300);
    const MOST_KEYS = Keys(1500);

    const Old = (rows: Selection<SalesRow>) =>
      rows.filter((one) => one.key(field).eq(old));

    const SELECTIONS = [
      {
        name: "a filter after a limit",
        select: () => Old(Rows(table).slice(0, ROWS)),
        count: ROWS / 2,
      },
      {
        name: "a limit after a filter",
        select: () => Old(Rows(table)).orderBy("_id").slice(0, ROWS),
        count: ROWS / 2,
      },
      {
        name: "a limit after keys",
        select: () => Rows(table).getAll(KEYS).slice(0, KEYS.length),
        count: KEYS.length,
      },
      {
        name: "a limit above the matches after keys",
        select: () => Rows(table).getAll(MANY_KEYS).slice(0, ROWS),
        count: MANY_KEYS.length,
      },
      {
        name: "a limit above the matches after more than a thousand keys",
        select: () => Rows(table).getAll(MOST_KEYS).slice(0, ROWS),
        count: MOST_KEYS.length,
      },
    ];

    const WRITES = {
      delete: (rows: Selection<SalesRow>) => rows.delete(),
      update: (rows: Selection<SalesRow>) => rows.update({ [field]: written }),
    };

    async function VacuumBeforeCommit(): Promise<void> {
      const writer = await AcquireClient();
      try {
        await writer.query("BEGIN");
        await writer.query(
          `INSERT INTO ${relation} SELECT ${values} FROM generate_series(1, ${ROWS}) AS n`,
        );
        await AsOwner((owner) => owner.query(`VACUUM ANALYZE ${relation}`));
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
      await AsOwner((owner) => owner.query(`TRUNCATE ${relation}`));
      await VacuumBeforeCommit();
    });

    after(() => Rows(table).delete().run());

    for (const [verb, write] of Object.entries(WRITES)) {
      for (const { name, select, count } of SELECTIONS) {
        it(`${verb}s the rows of ${name} in under ${LIMIT_MS} ms`, async () => {
          const run = () => write(select()).run();
          expect(await CancelledAfter(LIMIT_MS, run)).to.equal(count);
          expect(await Old(Rows(table)).count().run()).to.equal(
            ROWS / 2 - count,
          );
          expect(await Rows(table).count().run()).to.equal(
            verb === "delete" ? ROWS - count : ROWS,
          );
        }).timeout(60_000);
      }
    }
  });
}
