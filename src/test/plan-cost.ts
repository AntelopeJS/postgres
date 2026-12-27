import type { Stream } from "@antelopejs/interface-database";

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

/** What PostgreSQL expects a stream to cost, which no load on the machine moves. */
export async function PlanCost<T>(stream: Stream<T>): Promise<number> {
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
