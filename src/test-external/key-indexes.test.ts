import { expect } from "chai";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { WaitForSchemaReady } from "../implementations/database/schema";
import { PlanCost } from "../test/plan-cost";
import { CLIENT_ROLE } from "./fixture";
import { AsOwner, type SalesTables } from "./sales";

const SCHEMA = "keyed";
const SEED_TIMEOUT_MS = 60_000;
const LEFT_ROWS = 5;
/** What a read that reaches the index may cost, of one whole read of the other table. */
const INDEXED_SHARE = 0.25;
const UUID = "00000000-0000-4000-8000-00000000000a";

const TABLES: readonly string[] = [
  `DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`,
  `CREATE SCHEMA ${SCHEMA}`,
  `CREATE COLLATION ${SCHEMA}.nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
  `CREATE TYPE ${SCHEMA}.state AS ENUM ('open', 'shut')`,
  `CREATE TABLE ${SCHEMA}.parents (id bigint PRIMARY KEY, ref uuid NOT NULL UNIQUE, label text)`,
  `INSERT INTO ${SCHEMA}.parents SELECT g, md5(g::text)::uuid, 'parent ' || g FROM generate_series(1, 100000) g`,
  `CREATE TABLE ${SCHEMA}.children (id int PRIMARY KEY, parent int, ref uuid, spelled text, refs uuid[])`,
  `INSERT INTO ${SCHEMA}.children
    SELECT g, g * 7, md5((g * 7)::text)::uuid, md5((g * 7)::text)::uuid::text,
      ARRAY[md5(g::text)::uuid, md5((g + 1)::text)::uuid]
    FROM generate_series(1, 2000) g`,
  `CREATE TABLE ${SCHEMA}.lines (x int, y int, PRIMARY KEY (x, y))`,
  `INSERT INTO ${SCHEMA}.lines SELECT g / 10, g % 10 FROM generate_series(1, 20000) g`,
  `CREATE TABLE ${SCHEMA}.wide_lines (x bigint, y smallint, PRIMARY KEY (x, y))`,
  `INSERT INTO ${SCHEMA}.wide_lines SELECT x, y FROM ${SCHEMA}.lines`,
  `CREATE TABLE ${SCHEMA}.counters (id int PRIMARY KEY, n bigint)`,
  `INSERT INTO ${SCHEMA}.counters VALUES (1, 9007199254740992), (2, 9007199254740993), (3, 7), (4, NULL)`,
  `CREATE VIEW ${SCHEMA}.amounts AS SELECT n FROM ${SCHEMA}.counters`,
  `CREATE TABLE ${SCHEMA}.tokens (token uuid PRIMARY KEY)`,
  `INSERT INTO ${SCHEMA}.tokens VALUES ('${UUID}')`,
  `CREATE TABLE ${SCHEMA}.states (state ${SCHEMA}.state PRIMARY KEY)`,
  `INSERT INTO ${SCHEMA}.states VALUES ('open'), ('shut')`,
  `CREATE TABLE ${SCHEMA}.notes (id int PRIMARY KEY, spelled text, folded text COLLATE ${SCHEMA}.nocase)`,
  `INSERT INTO ${SCHEMA}.notes VALUES
    (1, '${UUID}', 'open'), (2, '${UUID.toUpperCase()}', 'SHUT'), (3, 'not-a-uuid', 'other'), (4, NULL, NULL)`,
  "ANALYZE",
  `GRANT USAGE ON SCHEMA ${SCHEMA} TO ${CLIENT_ROLE}`,
  `GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMA} TO ${CLIENT_ROLE}`,
];

const DEFINITION: SchemaDefinition = {
  parents: {
    fields: { id: "string", ref: "string", label: "string" },
    indexes: {},
  },
  children: {
    fields: {
      id: "number",
      parent: "string",
      ref: "string",
      spelled: "string",
      refs: "string[]",
    },
    indexes: {},
  },
  lines: { fields: { x: "number", y: "number" }, indexes: {} },
  wide_lines: { fields: { x: "number", y: "number" }, indexes: {} },
  counters: { fields: { id: "number", n: "number" }, indexes: {} },
  amounts: { fields: { n: "number" }, indexes: {} },
  tokens: { fields: { token: "string" }, indexes: {} },
  states: { fields: { state: "string" }, indexes: {} },
  notes: {
    fields: { id: "number", spelled: "string", folded: "string" },
    indexes: {},
  },
};

let schema: Schema<SalesTables>;

function Table(tableId: string) {
  return schema.instance().table(tableId);
}

function Page() {
  return Table("children").orderBy("id").slice(0, LEFT_ROWS);
}

interface KeyedRead {
  name: string;
  /** The table whose key index has to serve the comparison. */
  other: string;
  cost: () => Promise<number>;
}

const KEYED: KeyedRead[] = [
  {
    name: "a lookup from an array of uuid keys",
    other: "parents",
    cost: () => PlanCost(Page().lookup(Table("parents"), "refs", "ref")),
  },
  {
    name: "a join of a page on a uuid key",
    other: "parents",
    cost: () =>
      PlanCost(
        Page().joinInner(
          Table("parents"),
          (child, parent) => child.key("ref").eq(parent.key("ref")),
          (child, parent) => ({
            id: child.key("id"),
            label: parent.key("label"),
          }),
        ),
      ),
  },
  {
    name: "a left join of one row from an int key to a bigint key",
    other: "parents",
    cost: () =>
      PlanCost(
        Table("children")
          .filter((child) => child.key("id").eq(5))
          .join(
            Table("parents"),
            (child, parent) => child.key("parent").eq(parent.key("_id")),
            (child, parent) => ({
              id: child.key("id"),
              label: parent.key("label"),
            }),
          ),
      ),
  },
  {
    name: "a join on composite keys of other integer types",
    other: "wide_lines",
    cost: () => PlanCost(WideLines()),
  },
];

function WideLines() {
  return Table("lines")
    .filter((line) => line.key("x").eq(5))
    .joinInner(
      Table("wide_lines"),
      (line, wide) => line.key("_id").eq(wide.key("_id")),
      (line, wide) => ({ line: line.key("_id"), wide: wide.key("_id") }),
    );
}

describe("two external keys compared with each other", () => {
  before(async function () {
    this.timeout(SEED_TIMEOUT_MS);
    await AsOwner(async (owner) => {
      for (const statement of TABLES) {
        await owner.query(statement);
      }
    });
    schema = new Schema<SalesTables>(SCHEMA, DEFINITION);
    await WaitForSchemaReady(SCHEMA);
  });

  for (const { name, other, cost } of KEYED) {
    it(`plans ${name} below a quarter of the cost of reading the other table`, async () => {
      const whole = await PlanCost(Table(other));
      expect(await cost()).to.be.below(whole * INDEXED_SHARE);
    });
  }

  it("joins composite keys part by part across integer types", async () => {
    const rows = await WideLines().run();
    expect(rows).to.have.length(10);
    expect(rows.every((row) => row.line === row.wide)).to.equal(true);
  });

  it("joins a bigint read as a number with itself beyond 2^53, and not with its neighbour", async () => {
    const pairs = await Table("counters")
      .joinInner(
        Table("counters"),
        (a, b) => a.key("n").eq(b.key("n")),
        (a, b) => ({ left: a.key("id"), right: b.key("id") }),
      )
      .run();
    expect(pairs).to.have.deep.members([
      { left: 1, right: 1 },
      { left: 2, right: 2 },
      { left: 3, right: 3 },
    ]);
  });

  it("counts two bigints that read as one number once among distinct rows", async () => {
    const [rows] = await Table("tokens")
      .map(() => Table("amounts").distinct())
      .run();
    expect(rows).to.have.length(3);
  });

  it("matches no integer read as a number with one read as a string", async () => {
    const pairs = await Page()
      .joinInner(
        Table("parents"),
        (child, parent) => child.key("id").eq(parent.key("_id")),
        (child) => child.key("id"),
      )
      .run();
    expect(pairs).to.deep.equal([]);
  });

  const CHILDREN_READ = {
    "as they are stored": () => Page(),
    "after a map": () => Page().map((child) => child.merge({ seen: true })),
    "after another lookup": () =>
      Page().lookup(Table("parents"), "parent", "_id"),
    "after a slice and a filter": () =>
      Page().filter((child) => child.key("spelled").ne("none")),
  };

  for (const [name, children] of Object.entries(CHILDREN_READ)) {
    it(`looks rows up ${name} from an int read as a number to a bigint _id`, async () => {
      const rows = await children()
        .lookup(Table("parents"), "id", "_id")
        .map((child) => child.key("id").key("label"))
        .run();
      expect(rows).to.deep.equal([1, 2, 3, 4, 5].map((id) => `parent ${id}`));
    });
  }

  it("looks mapped rows up from an int _id to an int read as a number", async () => {
    const rows = await Table("notes")
      .orderBy("id")
      .map((note) => ({ counter: note.key("_id") }))
      .lookup(Table("counters"), "counter", "id")
      .map((note) => note.key("counter").key("_id"))
      .run();
    expect(rows).to.deep.equal(["1", "2", "3", "4"]);
  });

  it("finds a uuid by the text it reads as, and by no other spelling", async () => {
    const rows = await Table("notes")
      .orderBy("id")
      .lookup(Table("tokens"), "spelled", "_id")
      .run();
    expect(rows.map((row) => row.spelled)).to.deep.equal([
      { _id: UUID, token: UUID },
      null,
      null,
      null,
    ]);
  });

  it("finds an enum label by a text whose collation ignores case", async () => {
    const rows = await Table("notes")
      .orderBy("id")
      .lookup(Table("states"), "folded", "_id")
      .run();
    expect(rows.map((row) => row.folded)).to.deep.equal([
      { _id: "open", state: "open" },
      { _id: "shut", state: "shut" },
      null,
      null,
    ]);
  });
});
