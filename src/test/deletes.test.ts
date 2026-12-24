import { expect } from "chai";
import { Query as StagedQuery } from "@antelopejs/interface-database/query";
import type { Selection, Table } from "@antelopejs/interface-database";
import {
  QueryStage,
  type StagedObject,
} from "@antelopejs/interface-database/common";
import {
  CROSS_INSTANCE,
  type InstanceId,
  Schema,
} from "@antelopejs/interface-database/schema";

import { Query } from "../connection";
import {
  WaitForIndexes,
  WaitForSchemaReady,
} from "../implementations/database/schema";
import { TableReference } from "../implementations/database/identifier";

interface Session {
  _id: string;
  status: string;
  rank: number;
}

interface Mark {
  _id: string;
  session: string;
}

interface Tables {
  sessions: Session;
  marks: Mark;
}

const SCHEMA_ID = "deletes";

let schema: Schema<Tables>;

function Sessions(instance: InstanceId = "one") {
  return schema.instance(instance).table("sessions");
}

function Marks() {
  return schema.instance("one").table("marks");
}

function Old(rows: Selection<Session>): Selection<Session> {
  return rows.filter((row) => row.key("status").eq("old"));
}

function AppendDelete(rows: StagedObject): StagedQuery<number> {
  return new StagedQuery<number>(QueryStage("delete"), rows);
}

async function Left(): Promise<string[]> {
  const rows = await Query<{ row: string }>(
    `SELECT _instance || '/' || _id AS row FROM ${TableReference(SCHEMA_ID, "sessions")} ORDER BY 1`,
  );
  return rows.rows.map(({ row }) => row);
}

const EVERY_ROW = [
  "one/a",
  "one/b",
  "one/c",
  "one/d",
  "two/a",
  "two/b",
  "two/c",
  "two/d",
];

function Without(...removed: string[]): string[] {
  return EVERY_ROW.filter((row) => !removed.includes(row));
}

interface DeleteCase {
  name: string;
  rows: (sessions: Table<Session>) => StagedObject;
  one: string[];
  every: string[];
}

const CASES: DeleteCase[] = [
  {
    name: "filters",
    rows: Old,
    one: ["one/a", "one/b", "one/d"],
    every: ["one/a", "one/b", "one/d", "two/a", "two/c", "two/d"],
  },
  {
    name: "a filter that reads another table",
    rows: (sessions) =>
      sessions.filter((row) =>
        row.key("_id").eq(Marks().get(row.key("_id")).key("session")),
      ),
    one: ["one/b", "one/c"],
    every: ["one/b", "one/c", "two/b", "two/c"],
  },
  {
    name: "a limit",
    rows: (sessions) => Old(sessions).orderBy("rank", "desc").slice(0, 2),
    one: ["one/d", "one/b"],
    every: ["two/d", "two/c"],
  },
  {
    name: "an offset",
    rows: (sessions) => Old(sessions).orderBy("rank").slice(1),
    one: ["one/b", "one/d"],
    every: ["one/b", "one/d", "two/a", "two/c", "two/d"],
  },
  {
    name: "a filter after a limit",
    rows: (sessions) => Old(sessions.orderBy("rank", "desc").slice(0, 3)),
    one: ["one/d", "one/b"],
    every: ["two/d", "two/c"],
  },
  {
    name: "a key",
    rows: (sessions) => sessions.get("a"),
    one: ["one/a"],
    every: ["one/a"],
  },
  {
    name: "a distinct",
    rows: (sessions) => Old(sessions).distinct(),
    one: ["one/a", "one/b", "one/d"],
    every: ["one/a", "one/b", "one/d", "two/a", "two/c", "two/d"],
  },
];

describe("the rows a delete removes", () => {
  before(async () => {
    schema = new Schema<Tables>(SCHEMA_ID, {
      sessions: {
        fields: { status: "string", rank: "number" },
        indexes: { status: {} },
      },
      marks: { fields: { session: "string" }, indexes: {} },
    });
    await WaitForSchemaReady(SCHEMA_ID);
    await Marks().delete().run();
    await Marks()
      .insert([
        { _id: "b", session: "b" },
        { _id: "c", session: "c" },
        { _id: "d", session: "a" },
      ])
      .run();
  });

  beforeEach(async () => {
    await Sessions(CROSS_INSTANCE).delete().run();
    await Sessions("one")
      .insert([
        { _id: "a", status: "old", rank: 1 },
        { _id: "b", status: "old", rank: 2 },
        { _id: "c", status: "new", rank: 3 },
        { _id: "d", status: "old", rank: 4 },
      ])
      .run();
    await Sessions("two")
      .insert([
        { _id: "a", status: "old", rank: 5 },
        { _id: "b", status: "new", rank: 6 },
        { _id: "c", status: "old", rank: 7 },
        { _id: "d", status: "old", rank: 8 },
      ])
      .run();
  });

  for (const { name, rows, one, every } of CASES) {
    it(`are those that ${name} selects in one instance`, async () => {
      const count = await AppendDelete(rows(Sessions())).run();
      expect(await Left()).to.deep.equal(Without(...one));
      expect(count).to.equal(one.length);
    });

    it(`are those that ${name} selects across instances`, async () => {
      const count = await AppendDelete(rows(Sessions(CROSS_INSTANCE))).run();
      expect(await Left()).to.deep.equal(Without(...every));
      expect(count).to.equal(every.length);
    });
  }

  it("are none behind a join or a group, which are refused", async () => {
    const joined = Sessions().join(
      Marks(),
      (session, mark) => session.key("_id").eq(mark.key("session")),
      (session) => session,
    );
    const grouped = Sessions().group("status", (rows) => rows.count());
    for (const rows of [joined, grouped]) {
      const refusal = await AppendDelete(rows).run().then(String, String);
      expect(refusal).to.contain("must carry the origin of its table");
    }
    expect(await Left()).to.deep.equal(EVERY_ROW);
  });
});

function CancelWriteOnServer() {
  return Query(
    "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE state = 'active' AND (query LIKE 'DELETE FROM %' OR query LIKE 'UPDATE %')",
  );
}

describe("a write in an instance added since the last ANALYZE", () => {
  const ROWS = 100_000;
  const LIMIT_MS = 10_000;

  const SELECTIONS = {
    filters: Old,
    "filters and a limit": (rows: Selection<Session>) =>
      Old(rows).orderBy("rank").slice(0, ROWS),
  };

  const WRITES = {
    delete: (rows: Selection<Session>) => rows.delete(),
    update: (rows: Selection<Session>) => rows.update({ status: "done" }),
  };

  const STATISTICS = {
    "five instances": "'other' || (n % 5)",
    "an instance per row": "'other' || n",
  };

  const CASES = Object.entries(WRITES).flatMap(([verb, write]) =>
    Object.entries(SELECTIONS).flatMap(([name, select]) =>
      Object.entries(STATISTICS).map(([known, instances]) => ({
        title: `${verb}s ${ROWS} rows by ${name}, beside ${known}`,
        run: () => write(select(Sessions())).run(),
        instances,
        left: verb === "delete" ? ROWS / 2 : ROWS + ROWS / 2,
      })),
    ),
  );

  for (const { title, run, instances, left } of CASES) {
    it(`${title}, in under ${LIMIT_MS} ms`, async function () {
      this.timeout(60_000);
      const sessions = TableReference(SCHEMA_ID, "sessions");
      const Seed = (instance: string, status: string, rows: number) =>
        Query(
          `INSERT INTO ${sessions} (_instance, _id, status, rank) SELECT ${instance}, n, '${status}', n FROM generate_series(1, ${rows}) AS n`,
        );
      await WaitForIndexes(SCHEMA_ID);
      await Sessions(CROSS_INSTANCE).delete().run();
      await Query(`ALTER TABLE ${sessions} SET (autovacuum_enabled = false)`);
      await Seed(instances, "new", ROWS / 2);
      await Query(`ANALYZE ${sessions}`);
      await Seed("'one'", "old", ROWS);

      const limit = setTimeout(CancelWriteOnServer, LIMIT_MS);
      try {
        expect(await run()).to.equal(ROWS);
      } finally {
        clearTimeout(limit);
      }
      expect(await Sessions(CROSS_INSTANCE).count().run()).to.equal(left);
    });
  }
});
