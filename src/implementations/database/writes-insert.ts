import assert from "node:assert";
import { randomUUID } from "node:crypto";

import { TEXT } from "./types";
import { PRIMARY_KEY_LIST } from "./ddl";
import type { TableOrigin } from "./relation";
import type { DecodingContext } from "./context";
import { TextArrayOf } from "./jsonb";
import { type Compiled, Param, QuoteIdentifier, QuoteLiteral } from "./sql";
import { DeclaredColumns, PhysicalOrder, type TableModel } from "./fields";
import {
  EXTRA_COLUMN,
  ID_COLUMN,
  INSTANCE_COLUMN,
  OptionsOf,
  type QueryStage,
} from "./utils";
import {
  ID_AS_KEY,
  MembersByColumn,
  NameWhere,
  NoIdSupplied,
  type PayloadOptions,
  SplitPayload,
} from "./payload";
import {
  Assignment,
  InsertedDocuments,
  EMPTY_EXTRA,
  MergeExtra,
  NULL_VALUE,
  RequireInstance,
  type WriteCompiler,
  WriteTable,
} from "./writes-shared";
import { IsString } from "./guards";
import type { DocumentView } from "./member";

const EXCLUDED_ROW = "EXCLUDED";
const INSERTED: PayloadOptions = { id: ID_AS_KEY };
const SINGLE_GROUP = 1;
const GROUP_PREFIX = "g";
const GROUP_RESULT = "SELECT 1";

function Excluded(column: string): string {
  return `${EXCLUDED_ROW}.${QuoteIdentifier(column)}`;
}

/**
 * What a conflicting row does with the tuple that collided with it.
 * The two modes differ in which columns the statement names, not in what the `DO UPDATE` does.
 */
interface ConflictMode {
  everyColumn: boolean;
  extra: string;
}

const EXCLUDED_EXTRA = Excluded(EXTRA_COLUMN);

const CONFLICT_MODES = new Map<string, ConflictMode>([
  ["update", { everyColumn: false, extra: MergeExtra(EXCLUDED_EXTRA) }],
  ["replace", { everyColumn: true, extra: EXCLUDED_EXTRA }],
]);

function ConflictModeOf(stage: QueryStage): ConflictMode | undefined {
  const conflict: unknown = OptionsOf(stage)?.conflict;
  if (conflict === undefined || conflict === null) {
    return undefined;
  }
  const mode = IsString(conflict) ? CONFLICT_MODES.get(conflict) : undefined;
  assert(
    mode,
    `The '${stage.stage}' stage takes a conflict mode of ${[...CONFLICT_MODES.keys()].join(" or ")}, received ${JSON.stringify(conflict)}`,
  );
  return mode;
}

interface InsertRow {
  id: string;
  key: Compiled;
  values: Map<string, Compiled>;
  extra?: Compiled;
  /** The declared fields given a value that their column may be unable to hold. */
  doubtful: string[];
  /** The declared columns and undeclared names the document sets to `undefined`. */
  cleared: string[];
  removed: string[];
}

/**
 * The key a document supplies, if it supplies one at all.
 * Read off the raw payload as well as split out of it, since `insert` answers the id it wrote.
 */
function SuppliedId(document: DocumentView): string | undefined {
  const supplied = document.own(ID_COLUMN);
  if (supplied === undefined || NoIdSupplied(supplied)) {
    return undefined;
  }
  assert(
    supplied.kind === "text",
    `An inserted document's '${ID_COLUMN}' must be a string, received ${supplied.kind}`,
  );
  return supplied.value;
}

/**
 * One document, compiled into the pieces a tuple is assembled from.
 * A generated key is bound before the split, so a tuple's `$n` run in the order it reads them.
 */
function InsertRowOf(
  document: DocumentView,
  model: TableModel,
  context: DecodingContext,
): InsertRow {
  const supplied = SuppliedId(document);
  const id = supplied ?? randomUUID();
  const generated =
    supplied === undefined ? Param(context.params, id, TEXT) : undefined;
  const split = SplitPayload(document, model, context, INSERTED);
  const values = MembersByColumn(split);
  const key = generated ?? values.get(ID_COLUMN);
  assert(
    key,
    `An inserted row is keyed by the '${ID_COLUMN}' its payload supplied or by the one generated for it`,
  );
  values.delete(ID_COLUMN);
  const doubtful = split.named
    .filter(({ given }) => given !== undefined)
    .map(({ name }) => name)
    .sort();
  const cleared = [...split.cleared].sort();
  const removed = [...split.removed].sort();
  return { id, key, values, extra: split.extra, doubtful, cleared, removed };
}

/**
 * The declared columns some row of the batch writes, in the order the table declares them.
 * Derived from the compiled rows, so every column that bound a `$n` is one the tuples name.
 */
function BatchColumns(model: TableModel, rows: InsertRow[]): string[] {
  return DeclaredColumns(model).filter((column) =>
    rows.some((row) => row.values.has(column)),
  );
}

/**
 * One document's tuple, naming the batch's columns rather than its own, since widths must match.
 * The overflow document is `NOT NULL`, so a row with no undeclared keys writes an empty object.
 */
function RowTuple(row: InsertRow, columns: string[], instance: string): string {
  const declared = columns.map(
    (column) => row.values.get(column)?.sql ?? NULL_VALUE,
  );
  const values = PhysicalOrder(
    row.key.sql,
    instance,
    declared,
    row.extra?.sql ?? EMPTY_EXTRA,
  );
  return `(${values.join(", ")})`;
}

/**
 * The names the merged overflow document drops: the fields written, whose earlier value it may hold.
 * A value that its column cannot hold leaves the earlier one in place.
 */
function SupersededNames(
  model: TableModel,
  columns: string[],
  doubtful: string[],
): string[] {
  return Object.entries(model.fields)
    .filter(([, { column }]) => columns.includes(column))
    .map(([name, { column }]) =>
      doubtful.includes(name)
        ? NameWhere(name, `${Excluded(column)} IS NOT NULL`)
        : QuoteLiteral(name),
    );
}

function ConflictExtra(
  mode: ConflictMode,
  superseded: readonly string[],
): string {
  return mode.everyColumn || superseded.length === 0
    ? mode.extra
    : `(${mode.extra} - ${TextArrayOf(superseded)})`;
}

function ConflictClause(
  model: TableModel,
  columns: string[],
  mode: ConflictMode | undefined,
  [{ doubtful, cleared, removed }]: InsertRow[],
): string {
  if (!mode) {
    return "";
  }
  const emptied = mode.everyColumn ? [] : cleared;
  const assignments = [
    ...columns.map((column) => Assignment(column, Excluded(column))),
    ...emptied.map((column) => Assignment(column, NULL_VALUE)),
  ];
  const superseded = [
    ...SupersededNames(model, [...columns, ...emptied], doubtful),
    ...removed.map(QuoteLiteral),
  ];
  assignments.push(Assignment(EXTRA_COLUMN, ConflictExtra(mode, superseded)));
  return ` ON CONFLICT (${PRIMARY_KEY_LIST}) DO UPDATE SET ${assignments.join(", ")}`;
}

/**
 * The insert target, aliased so a `DO UPDATE` clause can name the row it collided with.
 * Unaliased, that reference is the bare table name, which reads as a different object.
 */
function InsertInto(origin: TableOrigin, columns: string[]): string {
  const named = PhysicalOrder(
    ID_COLUMN,
    INSTANCE_COLUMN,
    columns,
    EXTRA_COLUMN,
  ).map((column) => QuoteIdentifier(column));
  return `INSERT INTO ${WriteTable(origin)} (${named.join(", ")})`;
}

/** Everything one batch's statements share, whichever rows each of them writes. */
interface InsertPlan {
  origin: TableOrigin;
  mode?: ConflictMode;
  instance: string;
}

/** One complete statement over the rows given, naming exactly the columns those rows write. */
function GroupStatement(plan: InsertPlan, rows: InsertRow[]): string {
  const model = plan.origin.model;
  const columns = plan.mode?.everyColumn
    ? DeclaredColumns(model)
    : BatchColumns(model, rows);
  const tuples = rows.map((row) => RowTuple(row, columns, plan.instance));
  return `${InsertInto(plan.origin, columns)} VALUES ${tuples.join(", ")}${ConflictClause(model, columns, plan.mode, rows)}`;
}

/**
 * The rows of a batch, split into the groups that can share one column list without lying.
 * Only `conflict: "update"` groups, so each `DO UPDATE` names the columns its own rows wrote, and
 * clears what they set to `undefined`, and drops the same names from the overflow document.
 */
function RowGroups(plan: InsertPlan, rows: InsertRow[]): InsertRow[][] {
  if (!plan.mode || plan.mode.everyColumn) {
    return [rows];
  }
  const groups = new Map<string, InsertRow[]>();
  for (const row of rows) {
    const signature = JSON.stringify([
      BatchColumns(plan.origin.model, [row]),
      row.doubtful,
      row.cleared,
      row.removed,
    ]);
    const group = groups.get(signature);
    if (group) {
      group.push(row);
      continue;
    }
    groups.set(signature, [row]);
  }
  return [...groups.values()];
}

/**
 * The one statement a batch runs, however many column lists its rows needed.
 * Data-modifying CTEs make several column lists one round trip; a single group is emitted bare.
 */
function OneStatement(statements: string[]): string {
  if (statements.length === SINGLE_GROUP) {
    return statements[0];
  }
  const named = statements.map(
    (statement, index) =>
      `${QuoteIdentifier(`${GROUP_PREFIX}${index}`)} AS (${statement})`,
  );
  return `WITH ${named.join(", ")} ${GROUP_RESULT}`;
}

/**
 * Writes new rows, and answers the keys it generated for them in input order.
 *
 * The one write that never reads the relation, which is why the seam refuses it behind any stage
 * that shaped one and why it is the only write that has to reference the instance fragment the
 * query root already bound rather than binding its own.
 *
 * The keys are answered off the rows in the order the caller wrote them, never off the groups: the
 * groups are an ordering of the *statement*, and the answer belongs to the batch.
 */
export const InsertWrite: WriteCompiler = (target, stage, context) => {
  const instance = RequireInstance(target, stage);
  const documents = InsertedDocuments(stage);
  if (documents.length === 0) {
    return { sql: "", ids: [] };
  }
  const plan: InsertPlan = {
    origin: target.origin,
    mode: ConflictModeOf(stage),
    instance: instance.sql,
  };
  const rows = documents.map((document) =>
    InsertRowOf(document, target.origin.model, context),
  );
  const statements = RowGroups(plan, rows).map((group) =>
    GroupStatement(plan, group),
  );
  return { sql: OneStatement(statements), ids: rows.map((row) => row.id) };
};
