import { expect } from "chai";
import type { Stream } from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { AcquireClient, Query } from "../connection";
import { Render } from "../implementations/database/render";
import { QuoteIdentifier } from "../implementations/database/sql";
import { BuildRoot } from "../implementations/database/selection";
import { DecodingContext } from "../implementations/database/context";
import { CompileSubquery } from "../implementations/database/subquery";
import { CompileExpression } from "../implementations/database/expression";
import {
  QualifiedName,
  SchemaName,
} from "../implementations/database/identifier";
import {
  ApplyStages,
  CompileRelation,
} from "../implementations/database/pipeline";
import { WaitForIndexes } from "../implementations/database/schema";

interface Owner {
  _id: string;
  name: string;
  rank: number;
  title: { fr: string };
  "title.fr"?: string;
}

interface List {
  _id: string;
  owners: string[];
}

interface Tables {
  owners: Owner;
  lists: List;
}

interface StoredList {
  holds: string;
  stored: string | null;
  matches: string[];
}

const SCHEMA_ID = "lookup_array_key";
const INSTANCE = "one";
const OTHER_INSTANCE = "two";

const DEFINITION: SchemaDefinition = {
  owners: {
    fields: { name: "string", rank: "number", title: { fr: "string" } },
    indexes: { name: {}, rank: {}, titleFr: { fields: ["title.fr"] } },
  },
  lists: { fields: { owners: "string[]" }, indexes: {} },
};

const OWNER_NAMES = ["a", "b", "1", "true", "null", '["a"]', '{"a": 1}'];
const FOREIGN_NAMES = ["a", "c"];

const STORED_LISTS: StoredList[] = [
  { holds: "a repeated id", stored: '["b", "a", "b"]', matches: ["a", "b"] },
  { holds: "an unknown id", stored: '["a", "ghost"]', matches: ["a"] },
  { holds: "no value", stored: null, matches: [] },
  { holds: "a json null", stored: "null", matches: [] },
  { holds: "a listed null", stored: "[null]", matches: [] },
  { holds: "an empty list", stored: "[]", matches: [] },
  { holds: "a bare string", stored: '"a"', matches: ["a"] },
  { holds: "a bare number", stored: "1", matches: [] },
  { holds: "a number and its text", stored: '[1, "b"]', matches: ["b"] },
  { holds: "the text of a number", stored: '["1"]', matches: ["1"] },
  { holds: "a boolean", stored: "[true]", matches: [] },
  { holds: "a nested list", stored: '[["a"]]', matches: [] },
  { holds: "a listed object", stored: '[{"a": 1}]', matches: [] },
  { holds: "a bare object", stored: '{"a": 1}', matches: [] },
  { holds: "another instance's id", stored: '["c"]', matches: [] },
];

const RANKED_ID = "ranked";
const RANKED_LIST = '[1, "2", 3]';
const RANKED_MATCHES = ["b", "true"];

let schema: Schema<Tables>;

function MakeOwner(name: string, rank: number): Owner {
  return { _id: name, name, rank, title: { fr: name } };
}

function Table<K extends keyof Tables>(table: K, instance = INSTANCE) {
  return schema.instance(instance).table(table);
}

function OwnersBy(otherKey: "_id" | "name" | "rank" | "title.fr") {
  return Table("lists").lookup(Table("owners"), "owners", otherKey);
}

async function MatchesById(
  stream: ReturnType<typeof OwnersBy>,
): Promise<Map<string, string[]>> {
  const lists = await stream.run();
  return new Map(
    lists.map((list) => [
      list._id,
      list.owners.map((owner) => owner._id).sort(),
    ]),
  );
}

async function PlanOverIndexes<T>(stream: Stream<T>): Promise<string> {
  const context = new DecodingContext({
    expression: CompileExpression,
    subquery: CompileSubquery,
    relation: CompileRelation,
  });
  const root = BuildRoot(stream.build(), context);
  const sql = Render(ApplyStages(root.relation, root.rest, context));
  const client = await AcquireClient();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL enable_seqscan = off");
    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN ${sql}`,
      context.params.all(),
    );
    return plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function StoreList(id: string, stored: string | null): Promise<void> {
  const lists = QualifiedName(SchemaName(SCHEMA_ID), "lists");
  await Query(
    `INSERT INTO ${lists} (_id, _instance, owners) VALUES ($1, $2, $3::jsonb)`,
    [id, INSTANCE, stored],
  );
}

async function SeedTables(): Promise<void> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
  );
  schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
  await WaitForIndexes(SCHEMA_ID);
  await schema.createInstance(INSTANCE).run();
  await schema.createInstance(OTHER_INSTANCE).run();
  await Table("owners").insert(OWNER_NAMES.map(MakeOwner)).run();
  await Table("owners", OTHER_INSTANCE)
    .insert(FOREIGN_NAMES.map(MakeOwner))
    .run();
  for (const { holds, stored } of STORED_LISTS) {
    await StoreList(holds, stored);
  }
  await StoreList(RANKED_ID, RANKED_LIST);
}

describe("a lookup on an array local key", () => {
  before(SeedTables);

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
    await schema.destroyInstance(OTHER_INSTANCE).run();
  });

  for (const otherKey of ["_id", "name", "title.fr"] as const) {
    it(`matches '${otherKey}' against the strings the key holds, and nothing else`, async () => {
      const matches = await MatchesById(OwnersBy(otherKey));
      for (const { holds, matches: expected } of STORED_LISTS) {
        expect(matches.get(holds), holds).to.deep.equal(expected);
      }
    });

    it(`finds the rows through the index over '${otherKey}'`, async () => {
      expect(await PlanOverIndexes(OwnersBy(otherKey))).to.match(
        /Index Cond: .*= ANY/,
      );
    });
  }

  it("matches a number column against the numbers the key holds", async () => {
    const matches = await MatchesById(OwnersBy("rank"));
    expect(matches.get(RANKED_ID)).to.deep.equal(RANKED_MATCHES);
  });
});
