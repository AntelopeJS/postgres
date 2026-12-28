import assert from "node:assert";

import { ArrayOf, PhysicalType } from "./types";
import { Collected, VALUE_COLUMN } from "./jsonb";
import { AsJson, Predicate } from "./readings";
import {
  type Compiled,
  Filtered,
  QualifiedColumn,
  QuoteIdentifier,
} from "./sql";
import { DecodeFunction, type RecordedFunction, RecordedLambda } from "./value";
import { ClassifyMember, type Member } from "./member";
import { OptionsOf, type QueryStage } from "./utils";
import { FIRST_OPERAND, RequireOperand } from "./stage";
import type { PipelineStage, PipelineStageMap } from "./pipeline";
import type { DecodingContext, SubqueryProvider } from "./context";
import { ARG_STAGE } from "./subquery";
import {
  BuildDocument,
  type DocumentMember,
  JsonRowSource,
  type RowSource,
} from "./row-source";
import {
  type Aggregation,
  Maximum,
  Mean,
  Minimum,
  NamedField,
  Tally,
  Total,
} from "./stages-aggregate";
import {
  CurrentValue,
  IndexColumns,
  type Relation,
  SetProjection,
} from "./relation";
import { NestedRecord, Prepare, type RelationFlag } from "./render";
import { IsString } from "./guards";

/**
 * What a sub-stream has reduced a group's rows to so far.
 *
 * `value` is what one row yields and `source` is how a field name resolves against it — the pair
 * {@link Relation} carries as its projection and its row source, and carried here for the same
 * reason: a named field has to reach the table's own typed column, so `sum("age")` inside a group
 * is the text `sum("age")` outside one. Resolving a name out of the materialized
 * document instead would spell that document once per member of the mapper and lose nothing but
 * the resemblance.
 *
 * `deduped` is the value a pending dedup tells the rows apart by, which later stages may map to
 * another. It is pending rather than a stage of its own, because `distinct` leaves a stream: only the
 * terminal that follows it can spell the `DISTINCT` — see {@link Reduced}.
 *
 * `kept`, the conditions of the filters so far, is pending for the same reason.
 */
interface SubStream {
  source: RowSource;
  value: Compiled;
  deduped?: Compiled;
  kept: readonly string[];
}

/**
 * One step of a sub-stream fold: a state means it continues, a {@link Compiled} means it ended.
 */
type SubStreamStage = (
  state: SubStream,
  stage: QueryStage,
  context: DecodingContext,
) => SubStream | Compiled;

const FILTER = "filter";
const MAP = "map";
const DISTINCT = "distinct";
const COUNT = "count";
const SUM = "sum";
const AVERAGE = "avg";
const MINIMUM = "min";
const MAXIMUM = "max";

const DEDUPED_COLUMN = "deduped";

/** What an aggregate reads: the field it named, or whatever the sub-stream currently yields. */
function Operand(state: SubStream, stage: QueryStage): Compiled {
  const field = NamedField(stage);
  return field === undefined ? state.value : state.source.field(field);
}

/** A new value and the source that addresses it, which is what a projection is one level up. */
function Revalued(state: SubStream, value: Compiled): SubStream {
  return { ...state, source: new JsonRowSource(value), value };
}

/**
 * Reduces the value a sub-stream's terminal reads, over the distinct rows alone where a dedup is pending.
 *
 * `DISTINCT` inside an aggregate tells rows apart by what the aggregate reads. Where that is no longer
 * the deduped value, two distinct rows may read alike, so the group collects its distinct pairs of
 * both and the aggregate reads the second of each. The read value follows from the deduped one, so
 * there is one pair per distinct row. Both are computed inside the group's own aggregate, where the
 * group value is in reach whatever expression it is.
 */
function Reduced(
  state: SubStream,
  read: Compiled,
  aggregate: Aggregation,
  context: DecodingContext,
): Compiled {
  const { deduped, kept } = state;
  if (!deduped || deduped === read) {
    return aggregate(read, deduped !== undefined, kept);
  }
  const alias = context.nextAlias();
  const pair = [
    { column: DEDUPED_COLUMN, ...deduped },
    { column: VALUE_COLUMN, ...read },
  ].map(({ column, sql, type }) => ({
    column: `${QuoteIdentifier(column)} ${PhysicalType(type)}`,
    sql: `(${sql})::${PhysicalType(type)}`,
  }));
  const values = pair.map(({ sql }) => sql).join(", ");
  const columns = pair.map(({ column }) => column).join(", ");
  const pairs = Filtered(`array_agg(DISTINCT ROW(${values}))`, kept);
  const reduced = aggregate({
    sql: QualifiedColumn(alias, VALUE_COLUMN),
    type: read.type,
  });
  return {
    sql: `(SELECT ${reduced.sql} FROM unnest(${pairs}) AS ${QuoteIdentifier(alias)}(${columns}))`,
    type: reduced.type,
  };
}

const MapSubStream: SubStreamStage = (state, stage, context) => {
  const body = DecodeFunction(RecordedLambda(stage, FIRST_OPERAND), context, [
    state.source,
  ]);
  return Revalued(state, RequireOperand(body, stage, FIRST_OPERAND));
};

const FilterSubStream: SubStreamStage = (state, stage, context) => {
  assert(
    !state.deduped,
    "The 'filter' stage cannot follow a 'distinct' in a group's sub-stream: filter the rows first",
  );
  const body = DecodeFunction(RecordedLambda(stage, FIRST_OPERAND), context, [
    state.source,
  ]);
  const test = Predicate(RequireOperand(body, stage, FIRST_OPERAND));
  return { ...state, kept: [...state.kept, test.sql] };
};

const DistinctSubStream: SubStreamStage = (state, stage) => {
  const field = NamedField(stage);
  if (field === undefined) {
    return { ...state, deduped: state.value };
  }
  const value = state.source.field(field);
  return { ...Revalued(state, value), deduped: value };
};

/** The one terminal that reads the *presence* of a row rather than the value it yields. */
const CountSubStream: SubStreamStage = (state, stage) => {
  const field = NamedField(stage);
  if (field !== undefined) {
    return Tally(state.source.field(field), state.kept);
  }
  return Tally(state.deduped, state.kept);
};

function AggregateSubStream(aggregate: Aggregation): SubStreamStage {
  return (state, stage, context) =>
    Reduced(state, Operand(state, stage), aggregate, context);
}

/**
 * The stages a sub-stream accepts, each answering a state that continues the fold or the value
 * that ends it.
 *
 * **Two terminals, and only ever one of them.** A sub-stream either reduced its group to a single
 * value — `count`, `sum`, `avg`, `min`, `max` — or it is still a stream, being the bare parameter
 * or the result of a `map`, a `filter` or a `distinct`, in which case {@link CollectedRows} answers the
 * group's rows as one jsonb array. That second reading is what makes a `distinct` in a group's
 * mapper answer an array, and it comes free with the bare-stream case rather than as a rule of its
 * own.
 *
 * The five aggregate spellings are imported already applied from `stages-aggregate.ts`, so this
 * module names no PostgreSQL function of its own, and the collected form goes
 * through `jsonb.ts:Collected` for the same reason — `AGGREGATE_STAGES` is where the consequence of
 * a second table of either is written down.
 *
 * **`count` ignores {@link SubStream.value}, and that is deliberate.** A field-less `count` is
 * `count(*)` however the rows were mapped, because `count(<expr>)` skips NULLs and would answer a
 * different number than a bare `count()` the moment a mapped key were absent on some row — while
 * the contract asserts the two agree. A *pending dedup* is the one thing it does read, since
 * `distinct("f").count()` is asking for `count(DISTINCT f)` rather than for the row count — though
 * a field named on the `count` itself supersedes that dedup, so `distinct("a").count("b")` is
 * `count(DISTINCT b)` over every row. The shapes where it would discard a value the fold had
 * already decoded never arrive here at all — see {@link SubStreamProvider}.
 *
 * Everything else a stream can record is refused by name, and the message says it is the sub-stream
 * position that cannot take it, because the same stage is perfectly legal on the query one level
 * out.
 */
const SUB_STREAM_STAGES = new Map<string, SubStreamStage>([
  [FILTER, FilterSubStream],
  [MAP, MapSubStream],
  [DISTINCT, DistinctSubStream],
  [COUNT, CountSubStream],
  [SUM, AggregateSubStream(Total)],
  [AVERAGE, AggregateSubStream(Mean)],
  [MINIMUM, AggregateSubStream(Minimum)],
  [MAXIMUM, AggregateSubStream(Maximum)],
]);

function IsTerminal(step: SubStream | Compiled): step is Compiled {
  return "sql" in step;
}

/** The group's rows as one jsonb array — see {@link SUB_STREAM_STAGES} for when that is the answer. */
const CollectedRows: Aggregation = (value, distinct, kept) => ({
  sql: Collected(undefined, AsJson(value).sql, distinct, kept),
  type: ArrayOf(value.type),
});

function RefuseSubStreamStage(stage: QueryStage): never {
  throw new Error(
    `The '${stage.stage}' stage cannot appear in a group's sub-stream,` +
      " though it is legal on the query outside the group",
  );
}

function RefuseSecondTerminal(stage: QueryStage): never {
  throw new Error(
    `The '${stage.stage}' stage cannot follow an aggregate in a group's sub-stream,` +
      " since an aggregate may not read another one",
  );
}

function StepSubStream(
  state: SubStream | Compiled,
  stage: QueryStage,
  context: DecodingContext,
): SubStream | Compiled {
  if (IsTerminal(state)) {
    RefuseSecondTerminal(stage);
  }
  const handler = SUB_STREAM_STAGES.get(stage.stage);
  if (!handler) {
    RefuseSubStreamStage(stage);
  }
  return handler(state, stage, context);
}

const ROW_STAGES: ReadonlySet<string> = new Set([MAP, FILTER]);

/**
 * Drops each `map` whose value nothing reads: those between the last `filter` or `distinct` and a
 * field-less `count`.
 */
function WithoutUnreadMaps(stages: QueryStage[]): QueryStage[] {
  const last = stages.at(-1);
  if (last?.stage !== COUNT || NamedField(last) !== undefined) {
    return stages;
  }
  const names = stages.slice(0, -1).map(({ stage }) => stage);
  const read = Math.max(names.lastIndexOf(FILTER), names.lastIndexOf(DISTINCT));
  return names.every((name) => ROW_STAGES.has(name) || name === DISTINCT)
    ? [...stages.slice(0, read + 1), last]
    : stages;
}

/**
 * The {@link SubqueryProvider} a `group` binds its stream parameter to, over the rows of one group.
 *
 * Whatever the mapper does with that parameter arrives at `subquery.ts:CompileSubquery` as a stage
 * array headed by an `arg`, which hands the remaining stages here — see that function for why the
 * hand-off cannot go through the relation compiler. The stages are folded through
 * {@link SUB_STREAM_STAGES}, and the fold is the whole of what keeps one aggregate out of another's
 * argument: the first terminal ends it, and anything after one is refused rather than nested.
 *
 * The seed is read off the relation as the group found it, before any projection, and **once**,
 * before any of the mapper is decoded, so a sub-stream cannot change what the group selects after a
 * `$n` has been spent on it. The state it seeds is never mutated, since one mapper
 * binds this provider as many times as it names the parameter and each fold has to start where the
 * others did.
 *
 * **A field-less `count` decodes no `map` that no `filter` or `distinct` follows**, which is the same rule
 * applied to the stages rather than to the seed. {@link SUB_STREAM_STAGES} is where the reason its
 * answer does not depend on them is written down; folding them anyway would decode a mapper body, bind
 * its constants, and then discard the text holding them — leaving the statement binding a `$n` no
 * fragment references, which fails the bind `render.ts:DiscardOrder` names. A body this compiler
 * could not have decoded — or a `map` carrying none at all — goes unrefused with them, which is the
 * correct `count(*)` either way since `map` is one-to-one. Deciding the shape before decoding
 * anything is what `join` and `lookup` do for the same reason.
 *
 * A `distinct` keeps the maps ahead of it, since it makes the mapped value the thing being counted
 * rather than the rows. Any other stage takes the shortcut away: it is either a second terminal or a
 * stage this position refuses, and the fold has to run to reach it.
 */
export function SubStreamProvider(
  relation: Relation,
  context: DecodingContext,
): SubqueryProvider {
  const seed: SubStream = {
    source: relation.source,
    value: CurrentValue(relation),
    kept: [],
  };
  return (stages) => {
    const folded = WithoutUnreadMaps(stages).reduce<SubStream | Compiled>(
      (state, stage) => StepSubStream(state, stage, context),
      seed,
    );
    return IsTerminal(folded)
      ? folded
      : Reduced(folded, folded.value, CollectedRows, context);
  };
}

/**
 * Everything that blocks a whole-stream aggregate, plus an existing ordering.
 * A deliberate fourth copy of the five flags: each list names a different reason for the same set.
 */
const GROUP_BLOCKERS: readonly RelationFlag[] = [
  "projection",
  "limit",
  "offset",
  "distinct",
  "aggregated",
  "ordered",
];

const SINGLE_COLUMN = 1;
const ONLY_COLUMN = 0;

function GroupName(stage: QueryStage): string {
  const name: unknown = OptionsOf(stage)?.index;
  assert(
    IsString(name),
    "The 'group' stage is missing the index or field to group on",
  );
  return name;
}

/** One column is the value itself; a compound index is a document of its columns. */
function GroupValue(columns: DocumentMember[]): Compiled {
  return columns.length === SINGLE_COLUMN
    ? columns[ONLY_COLUMN]
    : BuildDocument(columns);
}

/** Whether the stages reduce a sub-stream or dedup it, rather than collect its rows as they come. */
function IsReduced(stages: QueryStage[]): boolean {
  return stages.some(
    ({ stage }) => !ROW_STAGES.has(stage) && SUB_STREAM_STAGES.has(stage),
  );
}

/**
 * Whether a mapper answers a list of the rows of its group, whose order is the one they are read in.
 * `stream` is the id the mapper's stream parameter is bound under.
 */
function CollectsRows(value: Member, stream: string): boolean {
  switch (value.kind) {
    case "list":
      return value.items().some((item) => CollectsRows(item, stream));
    case "record":
      return value.document
        .entries()
        .some(([, item]) => CollectsRows(item, stream));
    case "proxy":
    case "query": {
      const stages = value.value.build();
      const [head, ...rest] = stages;
      if (
        head?.stage === ARG_STAGE &&
        String(head.args[FIRST_OPERAND]) === stream
      ) {
        return !IsReduced(rest);
      }
      return stages.some((stage) =>
        stage.args.some((arg) => CollectsRows(ClassifyMember(arg), stream)),
      );
    }
    default:
      return false;
  }
}

/**
 * The rows a group reads. A mapped record is read member by member, except where the mapper collects
 * rows: reading members lets PostgreSQL pick another scan, and so another order for those lists.
 */
function GroupedRows(
  relation: Relation,
  mapper: RecordedFunction,
  context: DecodingContext,
): Relation {
  const [[stream], body] = mapper.args;
  const record = relation.mappedRecord;
  return record && !CollectsRows(ClassifyMember(body), String(stream))
    ? NestedRecord(relation, record, context)
    : Prepare(relation, GROUP_BLOCKERS, context);
}

/** The terms that tell two values apart: the members of a literal, or the value itself. */
function GroupTerms(value: Compiled): Compiled[] {
  return value.parts ? value.parts.values.flatMap(GroupTerms) : [value];
}

const GroupStage: PipelineStage = (relation, stage, context) => {
  const name = GroupName(stage);
  const mapper = RecordedLambda(stage, FIRST_OPERAND);
  const prepared = GroupedRows(relation, mapper, context);
  const columns = IndexColumns(prepared, name);
  const value = GroupValue(columns);
  prepared.groupBy.push(...columns.flatMap(GroupTerms));
  const mapped = DecodeFunction(mapper, context, [
    SubStreamProvider(prepared, context),
    value,
  ]);
  const grouped = SetProjection(
    prepared,
    RequireOperand(mapped, stage, FIRST_OPERAND),
  );
  grouped.aggregated = true;
  return grouped;
};

/**
 * Folds the stream into one row per group, with the mapper's result as each row's value.
 *
 * **One `GROUP BY`, not a query per group.** The rows a sub-stream aggregates are the rows the
 * pipeline has already selected, restricted to one group, which is what `GROUP BY` means; the
 * mapper's members are aggregate expressions in the one select list over it. Rendering the keys and
 * then a correlated subselect per member per group would re-read the table once per member and make
 * the group key the only thing the outer query computes.
 *
 * **The shape is settled before anything is decoded**: the columns are resolved and
 * the group value is built ahead of the mapper's body, because a handler that decoded the body and
 * then changed its mind about the grouping would have bound a `$n` no fragment references. Both
 * lambda parameters are bound through `value.ts:WithBoundArguments`, which unbinds them however the
 * decode ends — a mapper that throws mid-decode would otherwise leave the stream parameter bound
 * for the *next* query compiled on the same context.
 *
 * **The group value is built once and used twice**, once as the term and once inside the mapper's
 * result, for the reason `Relation.groupBy` holds compiled terms rather than text. A compound index
 * groups by each of its columns — each staying a bare, indexable column — and hands the mapper a
 * document of them, built through the shared `BuildDocument` so a jsonb-backed index field keeps
 * the nulls the caller stored inside it. Every column of that document is itself a term, so the
 * select list names nothing the `GROUP BY` does not. A list or a document that a `map` built follows
 * the same rule: its members are the terms, and the mapper is handed the literal rebuilt from them.
 *
 * **`42803` cannot bite, and this is the argument rather than a measurement.** Every select-list
 * expression comes from the mapper, and the mapper reaches exactly two things: the group value,
 * which *is* the term, and sub-stream values, which are aggregates or a `jsonb_agg`. The outer row
 * is not in scope for it — the obvious future extension, letting the mapper see the row, breaks
 * this silently on datasets where every group happens to have one row.
 *
 * The relation is left `aggregated` and **not** `single`: a later `count()` therefore wraps and
 * counts the groups, which is right, and there are many of them. A write after it is refused with
 * *"A row-mode relation must carry the origin of its table"* by `SetProjection` clearing the origin,
 * which is the same rule every reshaping stage lands on and is deliberately not restated here — a
 * second refusal would be the one that drifts, since a `group` that somehow kept its origin would
 * fail the new check and pass the old one.
 */
export const GROUP_STAGES: PipelineStageMap = {
  group: GroupStage,
};
