import assert from "node:assert";
import { IsQuery } from "@antelopejs/interface-database";
import type { QueryStage } from "@antelopejs/interface-database/common";
import { OptionsOf } from "./utils";

import type { Compiled } from "./sql";
import { Cast, Widen } from "./coerce";
import { KeyTypesOf, type SqlType } from "./types";
import { NamedField, type StoredDocument } from "./row-source";
import { HeldTypes, SideColumns, UnionRowSource } from "./union-source";
import type { DecodingContext } from "./context";
import { DecodeFunction, DecodeValue, RecordedLambda } from "./value";
import type { PipelineStage, PipelineStageMap } from "./pipeline";
import { ClampToRange, INT4_MAX, Numeric, Predicate } from "./readings";
import { FIRST_OPERAND, RequireOperand, SECOND_OPERAND } from "./stage";
import {
  CurrentValue,
  IsRepeatable,
  ScanColumns,
  type OrderTerm,
  type Relation,
  SetProjection,
  UnionRelation,
  ValueRelation,
} from "./relation";
import {
  HasFlag,
  Nested,
  Prepare,
  PrepareRow,
  type RelationFlag,
  Render,
  RowBound,
  SINGLE_ROW,
  WHERE_BLOCKERS,
} from "./render";
import { IsNumber, IsString } from "./guards";
import { ClassifyMember } from "./member";

/**
 * An `ORDER BY` runs before the row bounds, so those and an aggregate are what block it.
 * `distinct` is absent because it cannot be reached from here.
 */
const ORDER_BLOCKERS: readonly RelationFlag[] = [
  "projection",
  "limit",
  "offset",
  "aggregated",
];

/**
 * A row bound composes with nothing that is already bounding rows, and reads no field.
 * `projection` is absent, which is what keeps `map(…).slice(0, 2)` a single `SELECT`.
 */
const BOUND_BLOCKERS: readonly RelationFlag[] = [
  "limit",
  "offset",
  "aggregated",
];

const DESCENDING = "desc";

const LOWEST_BOUND = 0;
const HIGHEST_BOUND = INT4_MAX;

/**
 * Bounds a row count above as well as below, and reads an unreadable one or `NaN` as no bound.
 * The ceiling is `integer`'s, and the guard is what stops a NULL bound becoming `LIMIT 0`. PostgreSQL
 * orders `NaN` above every number, so without the guard it would clamp to that ceiling.
 */
function ClampBound(sql: string): string {
  const clamped = ClampToRange(sql, LOWEST_BOUND, HIGHEST_BOUND);
  return `CASE WHEN ${sql} < 'NaN' THEN ${clamped} END`;
}

/**
 * Reads a caller-supplied row bound as the `bigint` `LIMIT` and `OFFSET` take.
 * Cast explicitly through {@link ClampBound}, which is what keeps the cast itself total.
 */
function Bound(
  stage: QueryStage,
  index: number,
  context: DecodingContext,
): string {
  const compiled = DecodeValue(ClassifyMember(stage.args[index]), context);
  const bound = RequireOperand(compiled, stage, index);
  return RowBound(ClampBound(Numeric(bound).sql));
}

/**
 * Filters on computed members, which are computed only for the rows that the earlier filters kept.
 * One `WHERE` promises no order, so without this a member could fail on a row an earlier filter
 * drops, as a number too large to double does. A condition too long to spell again guards nothing.
 */
function FilterMembers(relation: Relation, condition: string): void {
  const under = relation.computedUnder;
  relation.where.push(
    under ? `(CASE WHEN ${under} THEN ${condition} END)` : condition,
  );
  const met = under ? `${under} AND ${condition}` : condition;
  if (IsRepeatable(met)) {
    relation.computedUnder = met;
  }
}

/**
 * Binds the predicate to the relation's own source rather than to a materialized document, which
 * is what keeps `filter((doc) => doc.key("age").gt(25))` reading a btree-indexed column. A
 * predicate that reads a mapped record whole wraps it, so that its document is built once.
 */
const FilterStage: PipelineStage = (relation, stage, context) => {
  const params = context.params.all().length;
  const { relation: prepared, row } = PrepareRow(
    relation,
    WHERE_BLOCKERS,
    context,
  );
  const body = DecodeFunction(RecordedLambda(stage, FIRST_OPERAND), context, [
    row,
  ]);
  const predicate = RequireOperand(body, stage, FIRST_OPERAND);
  const record = relation.mappedRecord;
  if (
    record &&
    row === relation.members &&
    predicate.sql.includes(record.sql)
  ) {
    context.params.truncate(params);
    return FilterStage({ ...relation, members: undefined }, stage, context);
  }
  const condition = `(${Predicate(predicate).sql})`;
  if (row === prepared.source) {
    prepared.where.push(condition);
  } else {
    FilterMembers(prepared, condition);
  }
  return prepared;
};

function SortName(stage: QueryStage): string {
  const name: unknown = OptionsOf(stage)?.index;
  assert(
    IsString(name),
    "The 'orderBy' stage is missing the index or field to sort on",
  );
  return name;
}

/**
 * Prepends the sort terms, so a later `orderBy` dominates an earlier one, as stable sorts compose.
 * No null ordering is spelled: naming one turns an index range scan into a sort.
 */
const OrderByStage: PipelineStage = (relation, stage, context) => {
  const { relation: prepared, row } = PrepareRow(
    relation,
    ORDER_BLOCKERS,
    context,
  );
  const name = SortName(stage);
  const descending = OptionsOf(stage)?.direction === DESCENDING;
  const columns =
    row === prepared.source
      ? ScanColumns(prepared, name)
      : [NamedField(row, name)];
  const terms = columns.flatMap((column): OrderTerm[] =>
    (column.native?.order ?? [column.sql]).map((sql) => ({ sql, descending })),
  );
  prepared.orderBy.unshift(...terms);
  return prepared;
};

/**
 * Closes a bound over the rows of a union, so that whatever follows runs for the rows it kept alone.
 * PostgreSQL would otherwise build a document, or run a lookup, for every row it sorts.
 */
function Bounded(relation: Relation, context: DecodingContext): Relation {
  return relation.source instanceof UnionRowSource
    ? Nested(relation, context)
    : relation;
}

const SliceStage: PipelineStage = (relation, stage, context) => {
  const prepared = Prepare(relation, BOUND_BLOCKERS, context);
  prepared.offset = Bound(stage, FIRST_OPERAND, context);
  const count: unknown = stage.args[SECOND_OPERAND];
  if (count !== undefined) {
    prepared.limit = Bound(stage, SECOND_OPERAND, context);
  }
  if (IsNumber(count)) {
    prepared.atMost = count;
  }
  return Bounded(prepared, context);
};

const NthStage: PipelineStage = (relation, stage, context) => {
  const prepared = Prepare(relation, BOUND_BLOCKERS, context);
  prepared.offset = Bound(stage, FIRST_OPERAND, context);
  prepared.limit = SINGLE_ROW;
  prepared.single = true;
  return Bounded(prepared, context);
};

const CONCATENATION = "UNION ALL";

interface UnionSide {
  relation: Relation;
  value: Compiled;
}

function Sided(relation: Relation): UnionSide {
  return { relation, value: CurrentValue(relation) };
}

/**
 * Renders one side of a union as a single-column `SELECT` of the type both sides meet at.
 * `UNION ALL` matches its branches by physical type, so each side is cast to the union's own.
 */
function Materialize(side: UnionSide, type: SqlType): string {
  return Render(SetProjection(side.relation, Cast(side.value, type)));
}

/**
 * Compiles the query the union concatenates, from its own `schema`/`instance`/`table` root.
 * Read off the stage and compiled through the same context, whose fold it asks for rather imports.
 */
function Concatenated(stage: QueryStage, context: DecodingContext): Relation {
  const other: unknown = stage.args[FIRST_OPERAND];
  assert(
    IsQuery(other),
    "The 'union' stage takes another query to concatenate",
  );
  return context.relation(other.build());
}

function Concatenation(left: string, right: string): string {
  return `((${left}) ${CONCATENATION} (${right}))`;
}

/** The columns behind a side's documents, unless it dedups them, which only the documents can tell. */
function StoredSide({ relation }: UnionSide): StoredDocument | undefined {
  return HasFlag(relation, ["distinct"])
    ? undefined
    : relation.source.stored?.();
}

/**
 * Concatenates two streams, keeping every row of both.
 *
 * Two sides that read their rows out of columns stay in columns, so that a later stage reads a key
 * without building the document of every row; any other pair is an ordinary value-mode relation. The
 * type is the {@link Widen} of the two sides, since each row carries only its own side's keys.
 */
const UnionStage: PipelineStage = (relation, stage, context) => {
  const left = Sided(relation);
  const right = Sided(Concatenated(stage, context));
  const type = Widen(left.value.type, right.value.type);
  const alias = context.nextAlias();
  const [leftRow, rightRow] = [StoredSide(left), StoredSide(right)];
  const declared = KeyTypesOf(type);
  if (!leftRow || !rightRow || !declared) {
    const from = Concatenation(
      Materialize(left, type),
      Materialize(right, type),
    );
    return ValueRelation(from, alias, type);
  }
  const held = HeldTypes([leftRow, rightRow]);
  const from = Concatenation(
    Render(left.relation, SideColumns(leftRow, held)),
    Render(right.relation, SideColumns(rightRow, held)),
  );
  return UnionRelation(
    from,
    alias,
    new UnionRowSource(alias, { declared, held }),
  );
};

/** The stages that select and order rows without reshaping what the relation yields. */
export const ROW_STAGES: PipelineStageMap = {
  filter: FilterStage,
  orderBy: OrderByStage,
  slice: SliceStage,
  nth: NthStage,
  union: UnionStage,
};
