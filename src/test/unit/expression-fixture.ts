import { ValueProxy } from "@antelopejs/interface-database";
import type { StagedObject } from "@antelopejs/interface-database/common";

import { RefusingCompilers } from "./spec-fixture";

import type { Compiled } from "../../implementations/database/sql";
import type { TableModel } from "../../implementations/database/fields";
import { DecodingContext } from "../../implementations/database/context";
import { CompileExpression } from "../../implementations/database/expression";

import {
  AliasedColumns,
  ColumnRowSource,
} from "../../implementations/database/row-source";
import {
  FLOAT,
  JsonOf,
  TEXT,
  TIMESTAMP,
} from "../../implementations/database/types";

const LAMBDA_ID_FLOOR = 0;

export const ROW_ID = LAMBDA_ID_FLOOR - 1;

export const VALUE_ID = LAMBDA_ID_FLOOR - 2;

export const SUBQUERY_ID = LAMBDA_ID_FLOOR - 3;

export const users: TableModel = {
  fields: {
    age: { column: "age", type: FLOAT },
    name: { column: "name", type: TEXT },
    createdAt: { column: "createdAt", type: TIMESTAMP },
    metadata: { column: "metadata", type: JsonOf({ level: FLOAT }) },
  },
};

/** JavaScript's own falsy table over a jsonb value, transcribed rather than imported. */
export const FALSEHOOD = `<> ALL (array['null', 'false', '0', '""']::jsonb[])`;

export const ELEMENT: Compiled = { sql: 'e."value"', type: TEXT };

export const SUBQUERY: Compiled = { sql: "(SELECT 1)", type: FLOAT };

export type Builder<Doc = any> = (doc: ValueProxy<Doc>) => StagedObject;

export function ExpressionFixture<Doc = any>(model: TableModel) {
  function NewContext(): DecodingContext {
    const context = new DecodingContext({
      ...RefusingCompilers(),
      expression: CompileExpression,
    });
    context.bind(ROW_ID, new ColumnRowSource(AliasedColumns("t"), model));
    return context;
  }

  function CompileIn(context: DecodingContext, build: Builder<Doc>): Compiled {
    return CompileExpression(build(ValueProxy.arg(ROW_ID)).build(), context);
  }

  function Compile(build: Builder<Doc>): Compiled {
    return CompileIn(NewContext(), build);
  }

  return { NewContext, CompileIn, Compile };
}

const base = ExpressionFixture(users);

export function NewContext(): DecodingContext {
  const context = base.NewContext();
  context.bind(VALUE_ID, ELEMENT);
  context.bind(SUBQUERY_ID, () => SUBQUERY);
  return context;
}

export function Compile(build: Builder): Compiled {
  return base.CompileIn(NewContext(), build);
}

export function Extra(key: string): string {
  return `("t"."_extra" -> '${key}')`;
}

export function AsText(sql: string): string {
  return `(CASE WHEN jsonb_typeof(${sql}) = 'string' THEN (${sql} #>> '{}') END)`;
}

export function Keys(operand: string, alias: string): string {
  return `(SELECT COALESCE(jsonb_agg("${alias}"."key" ORDER BY "${alias}"."ord"), '[]'::jsonb) FROM jsonb_object_keys(${operand}) WITH ORDINALITY AS "${alias}"("key", "ord"))`;
}
