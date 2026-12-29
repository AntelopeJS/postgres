import {
  ExpressionFixture,
  type Builder as ExpressionBuilder,
} from "./expression-fixture";
import type { TableModel } from "../../implementations/database/fields";
import {
  ArrayOf,
  BOOL,
  FLOAT,
  JsonOf,
  TEXT,
  TIMESTAMP,
} from "../../implementations/database/types";

const users: TableModel = {
  fields: {
    age: { column: "age", type: FLOAT },
    name: { column: "name", type: TEXT },
    tags: { column: "tags", type: ArrayOf(TEXT) },
    scores: { column: "scores", type: ArrayOf(FLOAT) },
    visits: { column: "visits", type: ArrayOf(TIMESTAMP) },
    entries: { column: "entries", type: ArrayOf(JsonOf({ at: TIMESTAMP })) },
    flags: { column: "flags", type: ArrayOf(BOOL) },
    nested: { column: "nested", type: ArrayOf(ArrayOf(FLOAT)) },
    metadata: { column: "metadata", type: JsonOf({ level: FLOAT }) },
  },
};

interface UserDoc {
  age: number;
  name: string;
  tags: string[];
  scores: number[];
  visits: Date[];
  entries: { at: Date }[];
  flags: boolean[];
  nested: number[][];
  metadata: { level: number };
  nope: number[][][];
}

export type Builder = ExpressionBuilder<UserDoc>;

export const { NewContext, Compile } = ExpressionFixture<UserDoc>(users);

export const TAGS = `"t"."tags"`;

export const EXTRA = `("t"."_extra" -> 'nope')`;

export function Guarded(operand: string, body: string): string {
  return `(CASE WHEN jsonb_typeof(${operand}) = 'array' THEN ${body} END)`;
}

export function Element(alias: string): string {
  return `"${alias}"."value"`;
}

export function Walk(
  operand: string,
  alias: string,
  aggregate: string,
  where = "",
): string {
  const columns = `AS "${alias}"("value", "ord")`;
  const source = `jsonb_array_elements(${operand}) WITH ORDINALITY ${columns}`;
  return `(SELECT ${aggregate} FROM ${source}${where})`;
}

export function Collected(alias: string, target: string): string {
  return `COALESCE(jsonb_agg(${target} ORDER BY "${alias}"."ord"), '[]'::jsonb)`;
}

export const FLOAT_PARAM = "($1::double precision)";
