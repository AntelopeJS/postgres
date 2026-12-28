import { expect } from "chai";
import { ValueProxy } from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { Query } from "../connection";
import { QuoteIdentifier } from "../implementations/database/sql";
import {
  QualifiedName,
  SchemaName,
} from "../implementations/database/identifier";
import { Schemas, WaitForIndexes } from "../implementations/database/schema";

interface Player {
  _id: string;
  _instance?: string;
  name: string;
  rank?: number | string | null;
  next?: number | string;
  note?: string;
  team?: string;
}

interface Tables {
  players: Player;
}

const SCHEMA_ID = "update_overflow";
const INSTANCE = "one";
const ID = "p1";
const HELD = "first";
const RANK = 2;

const BEFORE_RANK: SchemaDefinition = {
  players: { fields: { name: "string" }, indexes: {} },
};

const WITH_RANK: SchemaDefinition = {
  players: { fields: { name: "string", rank: "number" }, indexes: {} },
};

let schema: Schema<Tables>;

function Players() {
  return schema.instance(INSTANCE).table("players");
}

async function Converge(definition: SchemaDefinition): Promise<void> {
  schema = new Schema<Tables>(SCHEMA_ID, definition);
  await Schemas.register(SCHEMA_ID, definition);
  await WaitForIndexes(SCHEMA_ID);
}

/** Declares `rank` as a number once the row holds `rank` as given, which its column cannot hold. */
async function Holding(rank: string | null): Promise<void> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
  );
  await Converge(BEFORE_RANK);
  await schema.createInstance(INSTANCE).run();
  await Players()
    .insert({ _id: ID, name: "Ada", rank, next: RANK, note: "kept" })
    .run();
  await Converge(WITH_RANK);
}

async function OverflowKeys(): Promise<string[]> {
  const table = QualifiedName(SchemaName(SCHEMA_ID), "players");
  const { rows } = await Query<{ name: string }>(
    `SELECT jsonb_object_keys(_extra) AS name FROM ${table} WHERE _id = $1`,
    [ID],
  );
  return rows.map(({ name }) => name);
}

interface RankWrite {
  write: string;
  run: () => Promise<number | string[]>;
  rank: number | null;
}

const WRITES: RankWrite[] = [
  {
    write: "update given a document",
    run: () => Players().get(ID).update({ rank: RANK }).run(),
    rank: RANK,
  },
  {
    write: "update given a value read from the row's json",
    run: () =>
      Players()
        .get(ID)
        .update((row) => ({ rank: row.key("next") }))
        .run(),
    rank: RANK,
  },
  {
    write: "update given a value the row does not have",
    run: () =>
      Players()
        .get(ID)
        .update((row) => ({ rank: row.key("team") }))
        .run(),
    rank: null,
  },
  {
    write: "update given a constant document",
    run: () =>
      Players()
        .get(ID)
        .update(() => ValueProxy.constant({ rank: RANK }))
        .run(),
    rank: RANK,
  },
  {
    write: "update given the row merged with a new value",
    run: () =>
      Players()
        .get(ID)
        .update((row) => row.merge({ rank: RANK }))
        .run(),
    rank: RANK,
  },
  {
    write: "update beside an undeclared key",
    run: () => Players().get(ID).update({ rank: RANK, note: "kept" }).run(),
    rank: RANK,
  },
  {
    write: "update that removes the field",
    run: () => Players().get(ID).update({ rank: undefined }).run(),
    rank: null,
  },
  {
    write: "update that sets the field to null",
    run: () => Players().get(ID).update({ rank: null }).run(),
    rank: null,
  },
  {
    write: "insert that updates on conflict",
    run: () =>
      Players()
        .insert({ _id: ID, name: "Ada", rank: RANK }, { conflict: "update" })
        .run(),
    rank: RANK,
  },
  {
    write: "insert that updates on conflict with null",
    run: () =>
      Players()
        .insert({ _id: ID, name: "Ada", rank: null }, { conflict: "update" })
        .run(),
    rank: null,
  },
];

describe("a write to a field whose earlier value stayed in the overflow document", () => {
  after(() => schema.destroyInstance(INSTANCE).run());

  for (const { write, run, rank } of WRITES) {
    it(`answers the new value after: ${write}`, async () => {
      await Holding(HELD);
      await run();
      expect(await Players().get(ID).run()).to.deep.equal({
        _id: ID,
        _instance: INSTANCE,
        name: "Ada",
        rank,
        next: RANK,
        note: "kept",
      });
      expect(await OverflowKeys()).to.not.include("rank");
    });
  }

  it("answers the new value after an atomic mutation", async () => {
    await Holding(HELD);
    const request = {
      type: "update",
      revisionField: "note",
      expectedRevision: "kept",
      nextRevision: "changed",
      patch: { rank: RANK },
    } as const;
    expect(await Players().atomicMutation(ID, request).run()).to.equal(
      "applied",
    );
    expect(await Players().get(ID).run()).to.include({
      rank: RANK,
      note: "changed",
    });
  });

  it("writes a batch that gives one row a new value and another the value it holds", async () => {
    await Holding(HELD);
    await Players().insert({ _id: "p2", name: "Bob" }).run();
    await Players()
      .insert(
        [
          { _id: "p2", name: "Bob", rank: RANK },
          { _id: ID, name: "Eve", rank: HELD },
        ],
        { conflict: "update" },
      )
      .run();
    const rows = await Players().orderBy("_id").run();
    expect(rows.map(({ name, rank }) => [name, rank])).to.deep.equal([
      ["Eve", HELD],
      ["Bob", RANK],
    ]);
  });

  it("answers the new value over a stored null", async () => {
    await Holding(null);
    await Players().get(ID).update({ rank: RANK }).run();
    expect((await Players().get(ID).run()).rank).to.equal(RANK);
  });

  it("repairs a row an earlier version left with both values, and counts it as changed", async () => {
    await Holding(HELD);
    const table = QualifiedName(SchemaName(SCHEMA_ID), "players");
    await Query(`UPDATE ${table} SET rank = ${RANK}`);
    expect((await Players().get(ID).run()).rank).to.equal(HELD);
    expect(await Players().get(ID).update({ rank: RANK }).run()).to.equal(1);
    expect((await Players().get(ID).run()).rank).to.equal(RANK);
  });

  it("keeps the earlier value where a write does not name the field", async () => {
    await Holding(HELD);
    await Players().get(ID).update({ name: "Bob" }).run();
    await Players()
      .get(ID)
      .update(() => ValueProxy.constant({ note: "new" }))
      .run();
    await Players()
      .insert({ _id: ID, name: "Eve" }, { conflict: "update" })
      .run();
    expect((await Players().get(ID).run()).rank).to.equal(HELD);
  });

  it("keeps the earlier value where the document read is written straight back", async () => {
    await Holding(HELD);
    const read = await Players().get(ID).run();
    expect(await Players().get(ID).update(read).run()).to.equal(0);
    await Players()
      .get(ID)
      .update((row) => row.merge({ note: "kept" }))
      .run();
    await Players().insert(read, { conflict: "update" }).run();
    expect(await Players().get(ID).run()).to.deep.equal(read);
  });
});
