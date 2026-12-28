import { expect } from "chai";
import {
  IsDuplicateKeyError,
  type Query as RecordedQuery,
} from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { Query } from "../connection";
import { QuoteIdentifier } from "../implementations/database/sql";
import { SchemaName } from "../implementations/database/identifier";
import { WaitForIndexes } from "../implementations/database/schema";

interface Account {
  _id?: string;
  email: string;
  team: string;
  seat: number;
}

interface Tables {
  accounts: Account;
}

const DEFINITION: SchemaDefinition = {
  accounts: {
    fields: { email: "string", team: "string", seat: "number" },
    indexes: {
      email: { unique: true, crossInstance: true },
      teamSeat: { fields: ["team", "seat"], unique: true },
      team: {},
    },
  },
};

const ALPHA = "alpha";
const BETA = "beta";

async function Fresh(schemaId: string): Promise<Schema<Tables>> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(schemaId))} CASCADE`,
  );
  const schema = new Schema<Tables>(schemaId, DEFINITION);
  await WaitForIndexes(schemaId);
  await schema.createInstance(ALPHA).run();
  await schema.createInstance(BETA).run();
  return schema;
}

function Accounts(schema: Schema<Tables>, instance: string = ALPHA) {
  return schema.instance(instance).table("accounts");
}

function Row(id: string, email: string, seat: number): Account {
  return { _id: id, email, team: "core", seat };
}

/** The error a write was refused with, failing the test when it was not refused. */
async function Refusal(write: RecordedQuery<unknown>): Promise<Error> {
  try {
    await write.run();
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return err;
  }
  return expect.fail("the write should have been refused");
}

async function expectDuplicate(
  write: RecordedQuery<unknown>,
  index: string,
  fields: string[],
): Promise<void> {
  const err = await Refusal(write);
  if (!IsDuplicateKeyError(err)) throw err;
  expect(err.index).to.equal(index);
  expect(err.fields).to.deep.equal(fields);
}

describe("duplicate keys", () => {
  let schema: Schema<Tables>;

  beforeEach(async () => {
    schema = await Fresh("duplicate_keys");
  });

  it("refuses a second row with the same _id as a duplicate of _id", async () => {
    await Accounts(schema)
      .insert(Row("a", "a@x", 1))
      .run();
    await expectDuplicate(
      Accounts(schema).insert(Row("a", "other@x", 2)),
      "_id",
      ["_id"],
    );
  });

  it("upserts on _id under a conflict mode instead of refusing", async () => {
    await Accounts(schema)
      .insert(Row("a", "a@x", 1))
      .run();
    await Accounts(schema)
      .insert(Row("a", "b@x", 2), { conflict: "update" })
      .run();
    const row = await Accounts(schema).get("a").run();
    expect(row?.email).to.equal("b@x");
  });

  it("refuses an insert that clashes on a unique secondary index, conflict mode or not", async () => {
    await Accounts(schema)
      .insert(Row("a", "a@x", 1))
      .run();
    await expectDuplicate(
      Accounts(schema).insert(Row("b", "a@x", 2)),
      "email",
      ["email"],
    );
    await expectDuplicate(
      Accounts(schema).insert(Row("b", "a@x", 2), { conflict: "update" }),
      "email",
      ["email"],
    );
    expect(await Accounts(schema).count().run()).to.equal(1);
  });

  it("refuses an update and a replace that clash on a unique index", async () => {
    await Accounts(schema)
      .insert([Row("a", "a@x", 1), Row("b", "b@x", 2)])
      .run();
    await expectDuplicate(
      Accounts(schema).get("b").update({ email: "a@x" }),
      "email",
      ["email"],
    );
    await expectDuplicate(
      Accounts(schema)
        .get("b")
        .replace(Row("b", "b@x", 1)),
      "teamSeat",
      ["team", "seat"],
    );
    const row = await Accounts(schema).get("b").run();
    expect(row).to.include({ email: "b@x", seat: 2 });
  });

  it("refuses a compound key only when every field matches", async () => {
    await Accounts(schema)
      .insert(Row("a", "a@x", 1))
      .run();
    await Accounts(schema)
      .insert(Row("b", "b@x", 2))
      .run();
    await Accounts(schema)
      .insert({
        _id: "c",
        email: "c@x",
        team: "ops",
        seat: 1,
      })
      .run();
    await expectDuplicate(
      Accounts(schema).insert(Row("d", "d@x", 1)),
      "teamSeat",
      ["team", "seat"],
    );
  });

  it("accepts the same key in two instances, crossInstance included", async () => {
    await Accounts(schema, ALPHA)
      .insert(Row("a", "a@x", 1))
      .run();
    await Accounts(schema, BETA)
      .insert(Row("a", "a@x", 1))
      .run();
    expect(await Accounts(schema, BETA).count().run()).to.equal(1);
  });
});

describe("a refused duplicate _id", () => {
  let schema: Schema<Tables>;

  beforeEach(async () => {
    schema = await Fresh("duplicate_keys");
  });

  it("keeps the connection it ran on, and a connection after any other error is replaced, where every error discarded it or none did", async () => {
    const backend = async () =>
      (await Query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]
        ?.pid;
    await Accounts(schema)
      .insert(Row("a", "a@x", 1))
      .run();
    const refused = await backend();
    await expectDuplicate(
      Accounts(schema).insert(Row("a", "other@x", 2)),
      "_id",
      ["_id"],
    );
    expect(await backend()).to.equal(refused);
    expect(await Accounts(schema).get("a").run()).to.include({ email: "a@x" });
    const failed = await backend();
    await Query("SELECT 'x'::int").catch(() => undefined);
    expect(await backend()).to.not.equal(failed);
  });

  it("is recognised by the key the server names, where an index keyed (_instance, _id) under another name or a value spelling that key is misread", async () => {
    const table = `${QuoteIdentifier(SchemaName("duplicate_keys"))}.accounts`;
    await Query(`ALTER TABLE ${table} DROP CONSTRAINT accounts_pkey`);
    await Query(
      `CREATE UNIQUE INDEX row_identity ON ${table} (_instance, _id)`,
    );
    await Query(`CREATE UNIQUE INDEX foreign_team ON ${table} (team)`);
    const spelled = { ...Row("a", "a@x", 1), team: "(_instance, _id)=(" };
    await Accounts(schema).insert(spelled).run();
    await expectDuplicate(Accounts(schema).insert(Row("a", "b@x", 2)), "_id", [
      "_id",
    ]);
    const foreign = await Refusal(
      Accounts(schema).insert({ ...spelled, _id: "b", email: "b@x", seat: 2 }),
    );
    expect(IsDuplicateKeyError(foreign)).to.equal(false);
  });
});

describe("upserting a batch of rows with different fields", () => {
  it("keeps the fields an upserted row is silent about, whatever the fields are called", async () => {
    const schemaId = "comma_fields";
    await Query(
      `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(schemaId))} CASCADE`,
    );
    const commas = new Schema<{
      t: { _id?: string; "a,b"?: string; a?: string; b?: string };
    }>(schemaId, {
      t: { fields: { "a,b": "string", a: "string", b: "string" }, indexes: {} },
    });
    const table = () => commas.instance(ALPHA).table("t");
    const stored = [
      { _id: "1", "a,b": "ab1", a: "a1", b: "b1" },
      { _id: "2", "a,b": "ab2", a: "a2", b: "b2" },
    ];
    await table().insert(stored).run();
    await table()
      .insert(
        [
          { _id: "1", "a,b": "new" },
          { _id: "2", a: "new", b: "new" },
        ],
        { conflict: "update" },
      )
      .run();
    const rows = await table()
      .orderBy("_id")
      .pluck("_id", "a,b", "a", "b")
      .run();
    expect(rows).to.deep.equal([
      { ...stored[0], "a,b": "new" },
      { ...stored[1], a: "new", b: "new" },
    ]);
  });
});
