import assert from "node:assert";

import type { DecodingContext } from "./context";
import { EXTRA_COLUMN, ID_COLUMN, INSTANCE_COLUMN } from "./utils";
import {
  type Compiled,
  JSON_NULL,
  QualifiedColumn,
  QuoteIdentifier,
} from "./sql";
import { IsJsonBacked, type SqlType } from "./types";
import { DeclaredColumns, PhysicalOrder, type TableModel } from "./fields";
import { ColumnRowSource, ExternalNames, type RowSource } from "./row-source";
import { DocumentRowSource } from "./document-source";
import { UnionRowSource } from "./union-source";
import {
  type JoinClause,
  OUTPUT_COLUMN,
  OutputValue,
  RecordRelation,
  type Relation,
  RequireOrigin,
  TableRelation,
  UnionRelation,
  ValueRelation,
} from "./relation";

/** An external relation's select list: each member read as its value, under its own name. */
function ExternalColumns(relation: Relation, model: TableModel): string[] {
  return ExternalNames(model).map(
    (name) => `${relation.source.field(name).sql} AS ${QuoteIdentifier(name)}`,
  );
}

function RowColumns(relation: Relation): string[] {
  const origin = RequireOrigin(relation);
  if (origin.model.external) {
    return ExternalColumns(relation, origin.model);
  }
  const declared = DeclaredColumns(origin.model);
  const columns = PhysicalOrder(
    ID_COLUMN,
    INSTANCE_COLUMN,
    declared,
    EXTRA_COLUMN,
  );
  return columns.map((column) => QualifiedColumn(relation.alias, column));
}

function SelectList(relation: Relation): string {
  const value = OutputValue(relation);
  if (!value) {
    return RowColumns(relation).join(", ");
  }
  return `${value.sql} AS ${QuoteIdentifier(OUTPUT_COLUMN)}`;
}

function PluckedColumn({ sql, type }: Compiled, index: number): string {
  const cell = IsJsonBacked(type)
    ? `(CASE WHEN ${sql} IS NOT NULL THEN jsonb_build_array(${sql}) END)`
    : type.kind === "timestamp"
      ? `floor(EXTRACT(EPOCH FROM ${sql}) * 1000)::double precision`
      : sql;
  return `${cell} AS ${QuoteIdentifier(`${OUTPUT_COLUMN}${index}`)}`;
}

function ReadList(relation: Relation): string {
  return (
    relation.plucked?.map(PluckedColumn).join(", ") ?? SelectList(relation)
  );
}

type ClauseBuilder = (relation: Relation) => string | undefined;

function SelectClause(relation: Relation, selected: string): string {
  const modifier = relation.distinct ? "DISTINCT " : "";
  return `SELECT ${modifier}${selected}`;
}

function FromItem(from: string, alias: string): string {
  return `${from} AS ${QuoteIdentifier(alias)}`;
}

function FromClause(relation: Relation): string {
  return `FROM ${FromItem(relation.from, relation.alias)}`;
}

function RenderJoin(join: JoinClause): string {
  return `${join.kind} ${FromItem(join.from, join.alias)} ON ${join.on}`;
}

function JoinClauses(relation: Relation): string | undefined {
  if (relation.joins.length === 0) {
    return undefined;
  }
  return relation.joins.map(RenderJoin).join(" ");
}

function WhereClause(relation: Relation): string | undefined {
  if (relation.where.length === 0) {
    return undefined;
  }
  return `WHERE ${relation.where.join(" AND ")}`;
}

function GroupByClause(relation: Relation): string | undefined {
  if (relation.groupBy.length === 0) {
    return undefined;
  }
  return `GROUP BY ${relation.groupBy.map((term) => term.sql).join(", ")}`;
}

function OrderTerms(relation: Relation): string | undefined {
  if (relation.orderBy.length === 0) {
    return undefined;
  }
  const terms = relation.orderBy.map(
    (term) => `${term.sql} ${term.descending ? "DESC" : "ASC"}`,
  );
  return terms.join(", ");
}

function OrderByClause(relation: Relation): string | undefined {
  const terms = OrderTerms(relation);
  return terms === undefined ? undefined : `ORDER BY ${terms}`;
}

const BOUND_PARAMETER = /\$\d/;
/** A quoted name or literal, whose text may itself read as a parameter. */
const QUOTED = /"(?:[^"]|"")*"|'(?:[^']|'')*'/g;

/**
 * Takes the order terms off the relation, spelled exactly as the clause spells them, for a nested
 * query that re-emits them inside `jsonb_agg(… ORDER BY …)`, where they are the whole of what makes
 * the array's order a promise rather than an observation.
 */
export function AbsorbOrder(relation: Relation): string | undefined {
  const terms = OrderTerms(relation);
  relation.orderBy = [];
  return terms;
}

/**
 * Drops the order terms of a relation whose aggregate no ordering can change.
 *
 * It refuses a term that carries a `$n`: the statement would bind a parameter no fragment
 * references, which PostgreSQL reports without naming anything about the query. Only a sort on a
 * projected document's member can carry one, and an aggregate wraps a projection first.
 */
export function DiscardOrder(relation: Relation): void {
  const terms = AbsorbOrder(relation);
  assert(
    terms === undefined || !BOUND_PARAMETER.test(terms.replace(QUOTED, "")),
    "An order term must carry no bound parameter where an aggregate discards it",
  );
}

const ONE_ROW = "1";

/**
 * Reads a row bound as the `bigint` {@link LimitClause} and {@link OffsetClause} take.
 *
 * The one owner of that cast, because it is this clause's business rather than any
 * one stage's: a decoded number is `double precision`, whose assignment cast is not guaranteed in
 * this position. Making the fragment total against a caller's number is the caller's half — the
 * clamp lives with the stage that decodes one.
 */
export function RowBound(sql: string): string {
  return `((${sql})::bigint)`;
}

/**
 * The bound that makes a relation answer at most one row, spelled once for all its callers.
 *
 * `nth` takes it because the contract asks for one row, and `lookup`'s lateral takes it because a
 * lateral answering more than one row would multiply the left side it was given. A second spelling
 * would be free to drift from this one — a bound that stopped clamping, or that stopped casting to
 * the type `LIMIT` takes — with nothing failing.
 */
export const SINGLE_ROW = RowBound(ONE_ROW);

function LimitClause(relation: Relation): string | undefined {
  return relation.limit === undefined ? undefined : `LIMIT ${relation.limit}`;
}

function OffsetClause(relation: Relation): string | undefined {
  return relation.offset === undefined
    ? undefined
    : `OFFSET ${relation.offset}`;
}

const CLAUSES: ClauseBuilder[] = [
  FromClause,
  JoinClauses,
  WhereClause,
  GroupByClause,
  OrderByClause,
  LimitClause,
  OffsetClause,
];

export function Render(
  relation: Relation,
  selected = SelectList(relation),
): string {
  const clauses = [
    SelectClause(relation, selected),
    ...CLAUSES.map((build) => build(relation)),
  ];
  return clauses.filter((clause) => clause !== undefined).join(" ");
}

/**
 * Renders the statement a read sends, which chooses a bounded page before it projects it, so only
 * the rows of the page compute their value. A final `pluck` over table columns selects one column per
 * member, which {@link Relation.plucked} lists, rather than its document.
 *
 * The page keeps every fragment of {@link Render} under the same alias and selects its whole row,
 * so the projection reads the columns it read before. A join, a group, a `DISTINCT` or an
 * aggregate renders as it is, and so does an external table, where a read names only declared
 * columns.
 */
export function RenderRead(relation: Relation): string {
  const paged =
    relation.projection !== undefined &&
    HasFlag(relation, ["limit", "offset"]) &&
    !HasFlag(relation, ["distinct", "aggregated"]) &&
    relation.joins.length === 0 &&
    relation.groupBy.length === 0 &&
    !relation.origin?.model.external;
  if (!paged) {
    return Render(relation, ReadList(relation));
  }
  const page = Render(relation, `${QuoteIdentifier(relation.alias)}.*`);
  return `SELECT ${ReadList(relation)} FROM ${FromItem(`(${page})`, relation.alias)}`;
}

/** The bound that skips no row and keeps the planner from pulling a subselect up into its parent. */
export const FENCE_OFFSET = RowBound("0");

const BARE_COLUMN = /^"(?:[^"]|"")+"\."(?:[^"]|"")+"$/;

function IsBareColumn(value: Compiled): boolean {
  return BARE_COLUMN.test(value.sql);
}

function Fenced(relation: Relation, selected: Compiled[]): Relation {
  const bounded = relation.limit !== undefined || relation.offset !== undefined;
  return bounded || selected.every(IsBareColumn)
    ? relation
    : { ...relation, offset: FENCE_OFFSET };
}

/** A fresh relation over the subselect that renders this one, reading what this one yields. */
function OverSubselect(relation: Relation, alias: string): Relation {
  const { projection, source } = relation;
  if (projection) {
    return ValueRelation(`(${Render(relation)})`, alias, projection.type);
  }
  if (source instanceof UnionRowSource) {
    const from = `(${Render(relation, source.columns())})`;
    return UnionRelation(from, alias, source.over(alias));
  }
  const origin = RequireOrigin(relation);
  const carried = relation.distinct ? [] : (source.carries?.() ?? []);
  const selected = [SelectList(relation), ...carried].join(", ");
  const reads = carried.length > 0 ? "carried" : "output";
  return TableRelation(`(${Render(relation, selected)})`, alias, origin, reads);
}

/**
 * Renders the relation into a subselect and starts a fresh one over it, addressing its output at a
 * new alias, or at its own where that {@link Relation.namesWrittenRow names the written row}.
 *
 * {@link Prepare} is the only door to a *conditional* wrap — the one a stage takes because a flag
 * blocks it. `Nested` is the door for a relation that is *becoming a FROM item of another
 * relation*, where the wrap is unconditional and the caller is not continuing the relation it
 * wrapped. The rule that mattered is untouched: a relation is still rendered exactly once, and
 * `Nested` is still the only thing that renders one into a subselect.
 *
 * The inner text is produced **once** and stored, so a fragment that took a guard emitting its
 * operand twice is paid for once per wrap level instead of compounding down the chain — the same
 * argument that makes a projection block another projection.
 *
 * Row mode survives, because the rendered select list preserves the physical column names, which
 * is what keeps a filter after a slice reading a btree-indexed column, and the rows of a union keep
 * their columns for the same reason. An external relation's bare columns are carried beside its
 * values, except through a `DISTINCT`, which they would count in. `single` and the
 * {@link AbsentValue} beside it carry through; `aggregated` does not, since the wrapping relation
 * is not itself an aggregate, and the remaining clauses — {@link Relation.joins} among them — are
 * already expressed in the rendered text.
 */
export function Nested(relation: Relation, context: DecodingContext): Relation {
  const namesWrittenRow = relation.namesWrittenRow && !relation.projection;
  const alias = namesWrittenRow ? relation.alias : context.nextAlias();
  const wrapped = OverSubselect(relation, alias);
  wrapped.single = relation.single;
  wrapped.atMost = relation.atMost;
  wrapped.absent = relation.absent;
  wrapped.namesWrittenRow = namesWrittenRow;
  wrapped.within = relation;
  return wrapped;
}

/** The relation over the row that the statement writes alone, in place of its table and its bounds. */
export function RenderOverWrittenRow(relation: Relation): string {
  const { within, alias } = relation;
  const clauses = [
    SelectClause(relation, SelectList(relation)),
    within && `FROM ${FromItem(`(${RenderOverWrittenRow(within)})`, alias)}`,
    WhereClause(relation),
  ];
  return clauses.filter((clause) => clause !== undefined).join(" ");
}

function MemberColumn(index: number): string {
  return `c${index}`;
}

type MemberRendering = (sql: string) => string;

const MEMBER_READINGS: Partial<Record<SqlType["kind"], MemberRendering>> = {
  text: (sql) => `(${sql})::text COLLATE "default"`,
  float: (sql) => `(${sql}) + 0`,
  json: (sql) => `COALESCE(${sql}, ${JSON_NULL})`,
  array: (sql) => `COALESCE(${sql}, ${JSON_NULL})`,
};

function MemberValue(member: Compiled): string {
  return MEMBER_READINGS[member.type.kind]?.(member.sql) ?? member.sql;
}

/**
 * {@link Nested} for a relation that yields a record: the subselect answers one typed column per
 * member instead of one jsonb document, so PostgreSQL reads and groups on the members themselves.
 *
 * Two members the document spells alike must stay one value in their columns: a text compares by
 * its characters whatever the type and the collation it came from, `-0` is `0`, and an absent json
 * value is a json null. A record of bare columns stays unfenced, by the rule of {@link Prepare}.
 */
export function NestedRecord(
  relation: Relation,
  record: Compiled,
  context: DecodingContext,
): Relation {
  const alias = context.nextAlias();
  const members: Compiled[] = [];
  const OverColumns = (value: Compiled): Compiled => {
    if (value.parts) {
      return value.parts.rebuild(value.parts.values.map(OverColumns));
    }
    const name = MemberColumn(members.length);
    members.push(value);
    return { sql: QualifiedColumn(alias, name), type: value.type };
  };
  const document = OverColumns(record);
  const columns = members.map(
    (member, index) =>
      `${MemberValue(member)} AS ${QuoteIdentifier(MemberColumn(index))}`,
  );
  const from = `(${Render(Fenced(relation, members), columns.join(", "))})`;
  const wrapped = RecordRelation(from, alias, document);
  wrapped.single = relation.single;
  wrapped.absent = relation.absent;
  return wrapped;
}

export type RelationFlag =
  | "projection"
  | "limit"
  | "offset"
  | "distinct"
  | "ordered"
  | "aggregated";

/**
 * The flags that block absorbing a predicate into `WHERE`, which is the relation's own clause order.
 *
 * A `WHERE` runs before the clauses that choose rows and cannot mention an aggregate at all.
 * Absorbing past a limit, an offset or a `DISTINCT` would filter the rows the relation had *before*
 * those clauses picked from them — `slice(0, 2).filter(…)` would test the whole table and then take
 * two — and absorbing past an aggregate raises
 * `42803 aggregate functions are not allowed in WHERE`. A pending projection blocks it for the same
 * reason it blocks every stage that resolves a field.
 *
 * Stated here rather than in the family that first needed it: every stage pushing onto
 * {@link Relation.where} blocks on exactly these, and a second copy of the list would be free to
 * drift from this one with nothing failing.
 */
export const WHERE_BLOCKERS: readonly RelationFlag[] = [
  "projection",
  "limit",
  "offset",
  "distinct",
  "aggregated",
];

type RelationPredicate = (relation: Relation) => boolean;

const FLAG_PREDICATES: Record<RelationFlag, RelationPredicate> = {
  projection: (relation) => relation.projection !== undefined,
  limit: (relation) => relation.limit !== undefined,
  offset: (relation) => relation.offset !== undefined,
  distinct: (relation) => relation.distinct,
  ordered: (relation) => relation.orderBy.length > 0,
  aggregated: (relation) => relation.aggregated,
};

/**
 * The one place a *conditional* wrap is decided: every stage continuing its own relation opens by
 * naming the flags that block it, and reaches {@link Nested} through nothing else.
 *
 * What a wrap preserves and what it drops is stated on {@link Nested}, which is also the door a
 * relation becoming a FROM item of another relation takes directly. A `group` over a mapped record
 * takes {@link NestedRecord} instead.
 *
 * A wrapped projection is fenced with {@link FENCE_OFFSET} unless a bound already fences it or it is
 * a bare column reference, so a computed value is evaluated once per row. A bare column costs
 * nothing to repeat, and pulling its subselect up is what lets min, max and distinct read an index. Without the fence the planner pulls the subselect up and substitutes
 * the projected expression into every reference to its output, and these wraps chain, so a stage
 * reading the value N times evaluates the whole prior chain N times per level. A row-mode wrap
 * stays unfenced, since its select list is plain columns and pulling it up is what lets a later
 * filter reach an index. A joined relation is not fenced either: the join reads its output in the
 * condition, where a pulled-up subselect lets an index serve each probe.
 */
export function Prepare(
  relation: Relation,
  blockedBy: readonly RelationFlag[],
  context: DecodingContext,
): Relation {
  const blocked = blockedBy.some((flag) => FLAG_PREDICATES[flag](relation));
  if (!blocked) {
    return relation;
  }
  const projection = relation.projection;
  return Nested(
    projection ? Fenced(relation, [projection]) : relation,
    context,
  );
}

/** Whether any of the named flags is raised on the relation. */
export function HasFlag(
  relation: Relation,
  flags: readonly RelationFlag[],
): boolean {
  return flags.some((flag) => FLAG_PREDICATES[flag](relation));
}

const ROW_CHOICES: readonly RelationFlag[] = [
  "limit",
  "offset",
  "distinct",
  "aggregated",
];

/**
 * The members of the document each row yields, where a stage may read them without a wrap.
 *
 * Nothing once the relation has chosen its rows: a stage after a bound works on those rows alone,
 * and a join absorbed under the bound would run for every row it discards.
 */
export function OpenMembers(relation: Relation): RowSource | undefined {
  if (HasFlag(relation, ROW_CHOICES)) {
    return undefined;
  }
  if (relation.projection) {
    return relation.members;
  }
  if (relation.source instanceof UnionRowSource) {
    return relation.source;
  }
  return relation.source instanceof ColumnRowSource
    ? new DocumentRowSource(relation.source)
    : undefined;
}

/** The relation a stage continues, and the row it reads. */
interface PreparedRow {
  relation: Relation;
  row: RowSource;
}

/** {@link Prepare} for a stage that reads members, which a projection blocks only where it hides them. */
export function PrepareRow(
  relation: Relation,
  blockedBy: readonly RelationFlag[],
  context: DecodingContext,
): PreparedRow {
  const members = relation.projection && OpenMembers(relation);
  if (members) {
    return { relation, row: members };
  }
  const prepared = Prepare(relation, blockedBy, context);
  return { relation: prepared, row: prepared.source };
}
