import assert from "node:assert";
import {
  type IndexBound,
  type IndexKeys,
  IsQueryStage,
  type StagedObject,
} from "@antelopejs/interface-database/common";

import {
  BOOL,
  FLOAT,
  IsArray,
  PhysicalType,
  type SqlType,
  TEXT,
  TIMESTAMP,
} from "./types";
import { StoredAs } from "./readings";
import { DecodeValue } from "./value";
import type { DecodingContext } from "./context";
import {
  type Compiled,
  QualifiedColumn,
  QuoteIdentifier,
  type ScalarParam,
} from "./sql";
import type { PipelineStage, PipelineStageMap } from "./pipeline";
import {
  ID_COLUMN,
  INSTANCE_COLUMN,
  OptionsOf,
  type QueryStage,
} from "./utils";
import { FIRST_OPERAND, RequireOperand, SECOND_OPERAND } from "./stage";
import { KeylessRefusal } from "./external-refusals";
import {
  type Relation,
  type TableOrigin,
  RequireOrigin,
  ScanColumns,
} from "./relation";
import { Prepare, SINGLE_ROW, WHERE_BLOCKERS } from "./render";
import { IsString } from "./guards";
import { ClassifyMember } from "./member";

const NO_KEYS = "FALSE";
const EQUALITY = "=";
const AT_LEAST = ">=";
const BELOW = "<";
const SINGLE_FIELD = 1;
const CONTAINS = "@>";

/**
 * The most values the keys of a `getAll` bind as a parameter each. A statement takes 65,535
 * parameters, so the scalar keys of a longer list travel as one array per field of the index. Under
 * it, separate parameters let PostgreSQL plan for the number of keys, which a sorted page needs.
 */
const MOST_VALUES_BOUND_ALONE = 30_000;

/** The type each kind of scalar key binds as, which is the one {@link DecodeValue} gives it. */
const SCALAR_TYPES = {
  text: TEXT,
  number: FLOAT,
  boolean: BOOL,
  date: TIMESTAMP,
} as const;

/** A key as a selection stage records it: an expression, one index value, or a compound tuple. */
type RecordedKey = StagedObject | IndexBound;

/**
 * One selection stage mid-compilation: the columns, the stage and index name, and the context.
 * All are needed at the bottom of the key walk, so they travel as one value rather than as three.
 */
interface KeySelection {
  relation: Relation;
  columns: Compiled[];
  indexId: string | undefined;
  stage: QueryStage;
  context: DecodingContext;
}

/**
 * Opens a selection stage the way `filter` opens, and resolves the columns its keys address.
 * An absent index name addresses `_id` directly rather than through the resolver.
 */
function Selected(
  relation: Relation,
  stage: QueryStage,
  context: DecodingContext,
  indexId: string | undefined,
): KeySelection {
  const prepared = Prepare(relation, WHERE_BLOCKERS, context);
  RequireKey(RequireOrigin(prepared), indexId);
  const columns =
    indexId === undefined
      ? [prepared.source.field(ID_COLUMN)]
      : ScanColumns(prepared, indexId);
  return {
    relation: prepared,
    columns: columns.map(Addressed),
    indexId,
    stage,
    context,
  };
}

/** Refuses reading by `_id` a relation that has no key to alias, rather than matching nothing. */
function RequireKey(origin: TableOrigin, indexId: string | undefined): void {
  const external = origin.model.external;
  const byKey = indexId === undefined || indexId === ID_COLUMN;
  if (external && !external.key && byKey) {
    throw KeylessRefusal(external);
  }
}

/**
 * A key column as the stage compares it: the bare column of an external relation, so its index
 * serves the match, keeping the native operand that converts each key into its type.
 */
function Addressed(column: Compiled): Compiled {
  return column.native ? { ...column, sql: column.native.sql } : column;
}

function IndexOption(stage: QueryStage): string | undefined {
  const name: unknown = OptionsOf(stage)?.index;
  if (name === undefined || name === null) {
    return undefined;
  }
  assert(
    IsString(name),
    `The '${stage.stage}' stage names its index with a string, received ${ClassifyMember(name).kind}`,
  );
  return name;
}

/**
 * Reads one caller-supplied key as the type of the column it addresses.
 * Only `undefined` is an absent operand; a `null` key is a value, and deliberately not an open bound.
 */
function KeyValue(
  selection: KeySelection,
  key: RecordedKey,
  column: Compiled,
  index: number,
  operator = EQUALITY,
): string {
  const value = RequireOperand(
    DecodeValue(ClassifyMember(key), selection.context),
    selection.stage,
    index,
  );
  return StoredKey(value, column, operator);
}

function StoredKey(
  value: Compiled,
  column: Compiled,
  operator: string,
): string {
  const stored = StoredAs(value, column.type);
  return column.native ? column.native.bind(stored.sql, operator) : stored.sql;
}

/** An array at the top level is always a list of keys, which is what the varargs form means. */
function KeyList(argument: IndexKeys): RecordedKey[] {
  return Array.isArray(argument) ? argument : [argument];
}

/**
 * One key, taken whole against a single-field index and element-wise against a compound one.
 * A hole inside a tuple is named by the index and the position it is missing from.
 */
function KeyTuple(selection: KeySelection, key: RecordedKey): string {
  const columns = selection.columns;
  if (columns.length === SINGLE_FIELD) {
    return KeyValue(selection, key, columns[0], FIRST_OPERAND);
  }
  assert(
    Array.isArray(key) && key.length === columns.length,
    `The '${selection.indexId}' index takes a key of ${columns.length} values, received ${Array.isArray(key) ? `${key.length} values` : ClassifyMember(key).kind}`,
  );
  const parts = key.map((part, position) => {
    assert(
      part !== undefined,
      `The '${selection.indexId}' index takes a value for every field, and has none at position ${position}`,
    );
    return KeyValue(selection, part, columns[position], FIRST_OPERAND);
  });
  return `(${parts.join(", ")})`;
}

/**
 * Matches a key against a column holding a *list* of values, which is what `multi` declares.
 * Deliberately unguarded and spelled as a disjunction, so the GIN index stays reachable.
 */
function Contained(selection: KeySelection, keys: RecordedKey[]): string {
  const column = selection.columns[0];
  const tests = keys.map(
    (key) =>
      `(${column.sql} ${CONTAINS} ${KeyValue(selection, key, column, FIRST_OPERAND)})`,
  );
  return tests.join(" OR ");
}

/**
 * Refuses an index that keys on an array field beside others, naming the index.
 * A row-wise `IN` cannot spell containment for one member, and the DDL builds no GIN index for it.
 */
function RequireAddressable(selection: KeySelection): void {
  assert(
    !selection.columns.some((column) => IsArray(column.type)),
    `The '${selection.indexId}' index keys on an array field beside others, which no key addresses`,
  );
}

/** Scalar keys whose values have the same types, as one list of values per field of the index. */
interface KeyColumns {
  types: SqlType[];
  values: ScalarParam[][];
}

/** The scalar keys grouped by the types of their values, and every other key as it was recorded. */
interface SortedKeys {
  scalar: KeyColumns[];
  others: RecordedKey[];
}

interface ScalarKey {
  type: SqlType;
  value: ScalarParam;
}

function ScalarOf(key: RecordedKey): ScalarKey | undefined {
  const member = ClassifyMember(key);
  switch (member.kind) {
    case "text":
    case "number":
    case "boolean":
    case "date":
      return { type: SCALAR_TYPES[member.kind], value: member.value };
    default:
      return undefined;
  }
}

function SortKeys(keys: RecordedKey[], width: number): SortedKeys {
  const scalar = new Map<string, KeyColumns>();
  const others: RecordedKey[] = [];
  for (const key of keys) {
    const parts = width > SINGLE_FIELD && Array.isArray(key) ? key : [key];
    const read = parts.map(ScalarOf).filter((part) => part !== undefined);
    if (read.length !== width || parts.length !== width) {
      others.push(key);
      continue;
    }
    const kinds = read.map((part) => part.type.kind).join();
    const group = scalar.get(kinds) ?? {
      types: read.map((part) => part.type),
      values: read.map(() => []),
    };
    read.forEach((part, position) => group.values[position].push(part.value));
    scalar.set(kinds, group);
  }
  return { scalar: [...scalar.values()], others };
}

function Row(parts: string[]): string {
  return parts.length === SINGLE_FIELD ? parts[0] : `(${parts.join(", ")})`;
}

/** What a listed key compares with a column: one value, or one per column of a composite key. */
function ListedParts(value: Compiled, column: Compiled): string[] {
  const parts = column.native?.parts;
  return parts
    ? parts(StoredAs(value, column.type).sql, EQUALITY)
    : [StoredKey(value, column, EQUALITY)];
}

/**
 * Matches keys bound as one array per field. The list is materialized, so that each key is decoded
 * once: a condition that PostgreSQL tests on every row would otherwise decode every key each time.
 */
function Listed(selection: KeySelection, keys: KeyColumns): string {
  const { columns, context } = selection;
  const alias = context.nextAlias();
  const names = keys.types.map((_, position) => `k${position}`);
  const lists = keys.types.map(
    (type, position) =>
      `${context.params.add(keys.values[position])}::${PhysicalType(type)}[]`,
  );
  const stored = columns.flatMap((column, position) => {
    const sql = QualifiedColumn(alias, names[position]);
    return ListedParts({ sql, type: keys.types[position] }, column);
  });
  const list = `unnest(${lists.join(", ")}) AS ${QuoteIdentifier(alias)}(${names.join(", ")})`;
  const addressed = Row(columns.map((column) => column.sql));
  return IsArray(columns[0].type)
    ? `EXISTS (SELECT FROM ${list} WHERE ${addressed} ${CONTAINS} ${Row(stored)})`
    : `${addressed} IN (WITH keys AS MATERIALIZED (SELECT ${stored.join(", ")} FROM ${list}) SELECT * FROM keys)`;
}

/** Matches keys that each stand in the statement on their own. */
function Spelled(selection: KeySelection, keys: RecordedKey[]): string {
  const columns = selection.columns;
  if (IsArray(columns[0].type)) {
    return Contained(selection, keys);
  }
  const tuples = keys.map((key) => KeyTuple(selection, key));
  const addressed = Row(columns.map((column) => column.sql));
  return `${addressed} IN (${tuples.join(", ")})`;
}

/**
 * Matches a key list against one column, or a list of key tuples against a row of them.
 * An empty list is `FALSE`; a column declared as an array is matched by containment.
 */
function KeySet(selection: KeySelection, keys: RecordedKey[]): string {
  if (keys.length === 0) {
    return NO_KEYS;
  }
  const width = selection.columns.length;
  if (width > SINGLE_FIELD) {
    RequireAddressable(selection);
  }
  const isComposite = selection.columns[0].native?.parts !== undefined;
  if (!isComposite && keys.length * width <= MOST_VALUES_BOUND_ALONE) {
    return Spelled(selection, keys);
  }
  const { scalar, others } = SortKeys(keys, width);
  const tests = scalar.map((group) => Listed(selection, group));
  if (others.length > 0) {
    tests.push(Spelled(selection, others));
  }
  return tests.join(" OR ");
}

/**
 * Makes a key that names many rows name one of them, which only `CROSS_INSTANCE` can produce.
 * Ordered by `_instance` so a read and a delete agree on which row, and emitted only under it.
 */
function BoundToOneInstance(relation: Relation): void {
  if (!relation.crossInstance) {
    return;
  }
  relation.orderBy.push({
    sql: QualifiedColumn(relation.alias, INSTANCE_COLUMN),
    descending: false,
  });
  relation.limit = SINGLE_ROW;
}

/**
 * The one relation that answers `undefined` rather than `null` for a row that is not there.
 * No index name is read off the stage: `get` addresses the primary key by definition.
 */
const GetStage: PipelineStage = (relation, stage, context) => {
  assert(IsQueryStage(stage, "get"), "The 'get' stage reads a 'get' stage");
  const selection = Selected(relation, stage, context, undefined);
  const prepared = selection.relation;
  const column = selection.columns[0];
  const key = KeyValue(
    selection,
    stage.args[FIRST_OPERAND],
    column,
    FIRST_OPERAND,
  );
  prepared.where.push(`(${column.sql} = ${key})`);
  prepared.single = true;
  prepared.absent = undefined;
  BoundToOneInstance(prepared);
  return prepared;
};

/** Naming no index selects on the primary key, which is the contract's own default. */
const GetAllStage: PipelineStage = (relation, stage, context) => {
  assert(
    IsQueryStage(stage, "getAll"),
    "The 'getAll' stage reads a 'getAll' stage",
  );
  const selection = Selected(relation, stage, context, IndexOption(stage));
  const keys = KeyList(stage.args[FIRST_OPERAND]);
  selection.relation.where.push(`(${KeySet(selection, keys)})`);
  return selection.relation;
};

/**
 * Restricts the relation to a half-open range over one field, low inclusive and high exclusive.
 * A compound index and an array field are both refused by name, having no reading to offer.
 */
const BetweenStage: PipelineStage = (relation, stage, context) => {
  assert(
    IsQueryStage(stage, "between"),
    "The 'between' stage reads a 'between' stage",
  );
  const name = IndexOption(stage);
  assert(name !== undefined, "The 'between' stage is missing its field name");
  const selection = Selected(relation, stage, context, name);
  const columns = selection.columns;
  assert(
    columns.length === SINGLE_FIELD,
    `The 'between' stage ranges over one field, but '${name}' names ${columns.length}`,
  );
  const column = columns[0];
  assert(
    !IsArray(column.type),
    `The 'between' stage ranges over one value, but '${name}' holds a list`,
  );
  const low = KeyValue(
    selection,
    stage.args[FIRST_OPERAND],
    column,
    FIRST_OPERAND,
    AT_LEAST,
  );
  const high = KeyValue(
    selection,
    stage.args[SECOND_OPERAND],
    column,
    SECOND_OPERAND,
    BELOW,
  );
  selection.relation.where.push(`(${column.sql} ${AT_LEAST} ${low})`);
  selection.relation.where.push(`(${column.sql} ${BELOW} ${high})`);
  return selection.relation;
};

/**
 * The stages that pick rows by key, each absorbing one predicate exactly as `filter` does.
 *
 * A field declared as an array is the one place they part company: `getAll` matches it by
 * containment, which is the reading a `multi` index is created for, and `between` refuses it.
 */
export const SELECTION_STAGES: PipelineStageMap = {
  get: GetStage,
  getAll: GetAllStage,
  between: BetweenStage,
};
