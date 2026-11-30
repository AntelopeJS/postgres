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

interface Member {
  _id: string;
  name: string;
}

interface Project {
  _id: string;
  name: string;
  lead: string;
  backup: string;
  crew: string[];
}

interface Tables {
  team: Member;
  projects: Project;
}

interface ExplainRow {
  "QUERY PLAN": [{ Plan: { "Total Cost": number } }];
}

const SCHEMA_ID = "lookup_cost";
const INSTANCE = "one";
const PROJECT_COUNT = 25;
const MEMBER_COUNT = 12;
const CREW_KEY = "__fkeys_crew";
const MISSING_MEMBER = "member-missing";

const DEFINITION: SchemaDefinition = {
  team: { fields: { name: "string" }, indexes: {} },
  projects: {
    fields: {
      name: "string",
      lead: "string",
      backup: "string",
      crew: "string[]",
    },
    indexes: {},
  },
};

const MEMBERS: Member[] = Array.from({ length: MEMBER_COUNT }, (_, n) => ({
  _id: `member-${n}`,
  name: `Member ${n}`,
}));

function MemberId(n: number): string {
  return MEMBERS[n % MEMBER_COUNT]._id;
}

const PROJECTS: Project[] = Array.from({ length: PROJECT_COUNT }, (_, n) => ({
  _id: `project-${String(n).padStart(2, "0")}`,
  name: `Project ${n}`,
  lead: MemberId(n),
  backup: MemberId(n + 1),
  crew: [MemberId(n + 3), MISSING_MEMBER, MemberId(n + 2)],
}));

let schema: Schema<Tables>;

function Table<K extends keyof Tables>(table: K) {
  return schema.instance(INSTANCE).table(table);
}

/**
 * The read interface-data-api builds for a list with single and multiple foreign keys: each key
 * is looked up, and a multiple one is first copied aside so the looked-up rows can be put back in
 * the order of the stored keys, with `null` for a key that matched no row. The last projection reads
 * the restored row once per field, as a list projection does.
 */
function ProjectsWithCrew() {
  return Table("projects")
    .orderBy("_id")
    .lookup(Table("team"), "lead", "_id")
    .lookup(Table("team"), "backup", "_id")
    .map((row) => row.merge({ [CREW_KEY]: row.key("crew") }))
    .lookup(Table("team"), "crew", "_id")
    .map((row) =>
      row.merge({
        crew: row.key(CREW_KEY, []).map((key) =>
          row
            .key("crew")
            .filter((member) => member.key("_id").eq(key))
            .index(0)
            .default(null),
        ),
      }),
    )
    .without(CREW_KEY)
    .map((row) => ({
      _id: row.key("_id"),
      name: row.key("name"),
      lead: row.key("lead"),
      backup: row.key("backup"),
      crew: row.key("crew"),
    }));
}

function Compile<T>(stream: Stream<T>) {
  const context = new DecodingContext({
    expression: CompileExpression,
    subquery: CompileSubquery,
    relation: CompileRelation,
  });
  const root = BuildRoot(stream.build(), context);
  const relation = ApplyStages(root.relation, root.rest, context);
  return { sql: Render(relation), params: context.params.all() };
}

async function PlanCost<T>(stream: Stream<T>): Promise<number> {
  const compiled = Compile(stream);
  const client = await AcquireClient();
  try {
    const plan = await client.query<ExplainRow>(
      `EXPLAIN (FORMAT JSON) ${compiled.sql}`,
      compiled.params,
    );
    return plan.rows[0]["QUERY PLAN"][0].Plan["Total Cost"];
  } finally {
    client.release();
  }
}

async function JitThreshold(): Promise<number> {
  const result = await Query<{ cost: string }>(
    "SELECT boot_val AS cost FROM pg_settings WHERE name = 'jit_above_cost'",
  );
  return Number(result.rows[0].cost);
}

async function SeedTables(): Promise<void> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
  );
  schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
  await WaitForIndexes(SCHEMA_ID);
  await schema.createInstance(INSTANCE).run();
  await Table("team").insert(MEMBERS).run();
  await Table("projects")
    .insert([...PROJECTS].reverse())
    .run();
  for (const table of ["team", "projects"]) {
    await Query(`ANALYZE ${QualifiedName(SchemaName(SCHEMA_ID), table)}`);
  }
}

describe("a multiple-relation lookup restored to its key order", () => {
  before(SeedTables);

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
  });

  it("puts the looked-up rows back in key order, with null for a missing key", async () => {
    const rows = await ProjectsWithCrew().run();
    expect(rows.map((row) => row._id)).to.deep.equal(
      PROJECTS.map((project) => project._id),
    );
    expect(rows[0].lead?._id).to.equal(MemberId(0));
    expect(rows[0].crew.map((member) => member?.name)).to.deep.equal([
      MEMBERS[3].name,
      undefined,
      MEMBERS[2].name,
    ]);
  });

  it("plans below the cost that makes PostgreSQL compile it with JIT", async () => {
    const cost = await PlanCost(ProjectsWithCrew());
    expect(cost).to.be.below(await JitThreshold());
  });
});
