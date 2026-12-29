import type { Stream } from "@antelopejs/interface-database";
import type { QueryStage } from "@antelopejs/interface-database/common";

import { AcquireClient } from "../connection";
import { Render } from "../implementations/database/render";
import { BuildRoot } from "../implementations/database/selection";
import { DecodingContext } from "../implementations/database/context";
import { CompileSubquery } from "../implementations/database/subquery";
import { CompileExpression } from "../implementations/database/expression";
import {
  ApplyStages,
  CompileRelation,
} from "../implementations/database/pipeline";

interface ExplainRow {
  "QUERY PLAN": [{ Plan: { "Total Cost": number } }];
}

/** Compiles a stream or aggregate query into SQL and its bound parameters. */
export function CompileStream(stream: { build(): QueryStage[] }) {
  const context = new DecodingContext({
    expression: CompileExpression,
    subquery: CompileSubquery,
    relation: CompileRelation,
  });
  const root = BuildRoot(stream.build(), context);
  const relation = ApplyStages(root.relation, root.rest, context);
  return { sql: Render(relation), params: context.params.all() };
}

/** Runs EXPLAIN on `stream` inside a rolled-back transaction with each named planner method off. */
export async function ExplainText(
  stream: { build(): QueryStage[] },
  disabled: readonly string[],
): Promise<string> {
  const compiled = CompileStream(stream);
  const client = await AcquireClient();
  try {
    await client.query("BEGIN");
    for (const method of disabled) {
      await client.query(`SET LOCAL enable_${method} = off`);
    }
    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN ${compiled.sql}`,
      compiled.params,
    );
    return plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/** What PostgreSQL expects a stream to cost, which no load on the machine moves. */
export async function PlanCost<T>(stream: Stream<T>): Promise<number> {
  const compiled = CompileStream(stream);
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
