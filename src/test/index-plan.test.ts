import { expect } from "chai";
import { ValueProxy } from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { AcquireClient, Query } from "../connection";
import { Render } from "../implementations/database/render";
import type { QueryStage } from "../implementations/database/utils";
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

interface Person {
  _id: string;
  name: string;
}

interface Tables {
  people: Person;
}

interface PlanNode {
  "Node Type": string;
  Plans?: PlanNode[];
}

interface ExplainRow {
  "QUERY PLAN": [{ Plan: PlanNode }];
}

const SCHEMA_ID = "index_plan";
const INSTANCE = "one";
const ROW_COUNT = 20000;
const DISTINCT_NAMES = 50;
const SEED_TIMEOUT_MS = 60_000;
const PAGE = 20;

const DEFINITION: SchemaDefinition = {
  people: { fields: { name: "string" }, indexes: { name: {} } },
};

let schema: Schema<Tables>;

function People() {
  return schema.instance(INSTANCE).table("people");
}

function NodeTypes(node: PlanNode): string[] {
  return [node["Node Type"], ...(node.Plans ?? []).flatMap(NodeTypes)];
}

async function PlanNodes(stream: { build(): QueryStage[] }): Promise<string[]> {
  const context = new DecodingContext({
    expression: CompileExpression,
    subquery: CompileSubquery,
    relation: CompileRelation,
  });
  const root = BuildRoot(stream.build(), context);
  const relation = ApplyStages(root.relation, root.rest, context);
  const client = await AcquireClient();
  try {
    const plan = await client.query<ExplainRow>(
      `EXPLAIN (FORMAT JSON) ${Render(relation)}`,
      context.params.all(),
    );
    return NodeTypes(plan.rows[0]["QUERY PLAN"][0].Plan);
  } finally {
    client.release();
  }
}

async function SeedPeople(): Promise<void> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
  );
  schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
  await WaitForIndexes(SCHEMA_ID);
  await schema.createInstance(INSTANCE).run();
  const rows = Array.from({ length: ROW_COUNT }, (_, n) => ({
    _id: `person-${n}`,
    name: `name-${String(n % DISTINCT_NAMES).padStart(3, "0")}`,
  }));
  await People().insert(rows).run();
  await Query(`ANALYZE ${QualifiedName(SchemaName(SCHEMA_ID), "people")}`);
}

describe("a query over an indexed column", () => {
  before(async function () {
    this.timeout(SEED_TIMEOUT_MS);
    await SeedPeople();
  });

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
  });

  it("finds the rows whose column is in a constant list through the index", async () => {
    const nodes = await PlanNodes(
      People().filter((doc) =>
        ValueProxy.constant(["name-001", "name-002"]).includes(doc.key("name")),
      ),
    );
    expect(nodes.join()).to.match(/Index/);
    expect(nodes).to.not.include("Seq Scan");
  });

  it("finds the rows whose column with a default of null equals a value through the index", async () => {
    const nodes = await PlanNodes(
      People().filter((doc) => doc.key("name").default(null).eq("name-001")),
    );
    expect(nodes.join()).to.match(/Index/);
    expect(nodes).to.not.include("Seq Scan");
  });

  it("finds the rows whose key read with a default of null equals a value through the index", async () => {
    const nodes = await PlanNodes(
      People().filter((doc) => doc.key("name", null).eq("name-001")),
    );
    expect(nodes.join()).to.match(/Index/);
    expect(nodes).to.not.include("Seq Scan");
  });

  it("groups a mapped record on its columns, not on a document built for each row", async () => {
    const nodes = await PlanNodes(
      People()
        .map((doc) => ({ key: [doc.key("name"), doc.key("_id")] }))
        .group("key", (rows, key) => ({ key, count: rows.count() })),
    );
    expect(nodes).to.not.include("Subquery Scan");
  });

  it("filters a mapped record on its columns, and sorts a page of it through the index", async () => {
    const mapped = People().map((doc) => ({
      id: doc.key("_id"),
      label: doc.key("name"),
    }));
    const filtered = await PlanNodes(
      mapped.filter((row) => row.key("label").eq("name-001")),
    );
    expect(filtered).to.not.include("Subquery Scan");
    const page = await PlanNodes(mapped.orderBy("label").slice(0, PAGE));
    expect(page).to.include("Index Scan");
    expect(page).to.not.include("Sort");
  });

  it("reads the minimum through the index, not by scanning every row", async () => {
    const nodes = await PlanNodes(
      People()
        .map((doc) => doc.key("name"))
        .min(),
    );
    expect(nodes).to.include("Limit");
    expect(nodes).to.not.include("Seq Scan");
  });

  it("reads the maximum through the index, not by scanning every row", async () => {
    const nodes = await PlanNodes(
      People()
        .map((doc) => doc.key("name"))
        .max(),
    );
    expect(nodes).to.include("Limit");
    expect(nodes).to.not.include("Seq Scan");
  });
});
