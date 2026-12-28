import assert from "node:assert";

import type {
  CatalogInfo,
  ColumnDescription,
  EstimateSource,
  IndexDescription,
  Reference,
  RelationDescription,
  RelationKey,
  RelationKind,
  RelationSummary,
} from "@antelopejs/interface-database-catalog";

import { DatabaseError, type QueryResult } from "pg";

import { AcquireClient, Query } from "../../connection";
import { AccessOf, RELATIONS_SQL, type RelationRow } from "./external-access";
import {
  type CatalogColumn,
  type CatalogIndex,
  COLUMNS_SQL,
  INDEXES_SQL,
  KeyOf,
  ReadByRelation,
  type Related,
} from "./external-catalog";
import {
  AcceptedDeclarations,
  UnsupportedReason,
} from "./external-declarations";
import { Sequentially } from "./external-measures";
import {
  Describe,
  DescribeKeyColumns,
  IsReadOnly,
  ReadOnlyReason,
} from "./external-types";
import { QualifiedName } from "./identifier";

/** A foreign key; each `Table` is its relation's name quoted for a statement, whatever it contains. */
export interface ReferenceRow {
  name: string;
  fromTable: string;
  toTable: string;
  fromRelation: string;
  fromColumns: string[];
  toRelation: string;
  toColumns: string[];
}

interface InfoRow {
  version: string;
  database: string;
  role: string;
}

interface PlanRow {
  "QUERY PLAN": PlanNode[];
}

interface PlanEstimate {
  "Plan Rows": number;
}

interface PlanNode {
  Plan: PlanEstimate;
}

const ENGINE = "postgresql";

const NAMED_RELATIONS_SQL = RELATIONS_SQL.replace(
  "AND ($1::text[] IS NULL OR n.nspname = ANY($1::text[]))",
  "AND (n.nspname || '.' || c.relname) = ANY($1::text[])",
);

const COLUMN_LIST = (relation: string, keys: string) => `ARRAY(
      SELECT a.attname::text FROM unnest(con.${keys}) WITH ORDINALITY k(n, o)
      JOIN pg_attribute a ON a.attrelid = con.${relation} AND a.attnum = k.n
      ORDER BY k.o
    )`;

/**
 * Declared foreign keys out of or into each relation of `$1`, once per relation, inherited partition
 * copies left out.
 */
const REFERENCES_SQL = `
  SELECT r.relid, con.conname AS name,
    format('%I.%I', fn.nspname, fc.relname) AS "fromTable",
    format('%I.%I', tn.nspname, tc.relname) AS "toTable",
    fn.nspname || '.' || fc.relname AS "fromRelation", ${COLUMN_LIST("conrelid", "conkey")} AS "fromColumns",
    tn.nspname || '.' || tc.relname AS "toRelation", ${COLUMN_LIST("confrelid", "confkey")} AS "toColumns"
  FROM unnest($1::oid[]) r(relid)
  JOIN pg_constraint con ON r.relid IN (con.conrelid, con.confrelid)
  JOIN pg_class fc ON fc.oid = con.conrelid
  JOIN pg_namespace fn ON fn.oid = fc.relnamespace
  JOIN pg_class tc ON tc.oid = con.confrelid
  JOIN pg_namespace tn ON tn.oid = tc.relnamespace
  WHERE con.contype = 'f' AND con.conparentid = 0
  ORDER BY con.conname, con.oid`;

/** Relations whose catalog rows one query reads, so a large database sends no unbounded `oid[]`. */
const RELATIONS_PER_READ = 200;

const INFO_SQL = `
  SELECT current_setting('server_version') AS version, current_database() AS database,
    current_user AS role`;

const KINDS = new Map<string, RelationKind>([
  ["r", "table"],
  ["p", "partitioned"],
  ["v", "view"],
  ["m", "materialized"],
  ["f", "foreign"],
]);

function KindOf(row: RelationRow): RelationKind {
  const kind = KINDS.get(row.kind);
  assert(
    kind,
    `Relation ${RelationName(row)} has the unlisted kind '${row.kind}'`,
  );
  return kind;
}

export function RelationName(row: RelationRow): string {
  return `${row.schema}.${row.name}`;
}

export async function ReadInfo(): Promise<CatalogInfo> {
  const [row] = (await Query<InfoRow>(INFO_SQL)).rows;
  return { engine: ENGINE, ...row };
}

export async function ReadRelationRows(
  schemas?: string[],
): Promise<RelationRow[]> {
  return (await Query<RelationRow>(RELATIONS_SQL, [schemas ?? null])).rows;
}

export async function ReadNamedRelationRows(
  relations: string[],
): Promise<RelationRow[]> {
  return (await Query<RelationRow>(NAMED_RELATIONS_SQL, [relations])).rows;
}

function ExplainSql(row: RelationRow): string {
  return `EXPLAIN (FORMAT JSON) SELECT * FROM ${QualifiedName(row.schema, row.name)}`;
}

function PlanRowsOf(result: QueryResult<PlanRow>): number | null {
  try {
    return result.rows[0]["QUERY PLAN"][0].Plan["Plan Rows"];
  } catch {
    return null;
  }
}

/** The planner's row estimate, for a relation the server keeps no statistics on. */
function PlannedRows(row: RelationRow): Promise<number | null> {
  return Query<PlanRow>(ExplainSql(row)).then(PlanRowsOf, () => null);
}

/**
 * {@link PlannedRows} of each of `rows`, every `EXPLAIN` its own statement, sent on one client
 * without waiting for each answer unless `query_timeout` is set or the client is `pg-native`. One
 * that fails other than with a `DatabaseError` is sent again through the pool once the client is back.
 */
async function PlannedRowsOf(rows: RelationRow[]): Promise<(number | null)[]> {
  const client = await AcquireClient();
  const sending: { pipeline: boolean } = client;
  const isPipelined =
    !("native" in client) && !client.connectionParameters.query_timeout;
  sending.pipeline = isPipelined;
  const answers = await Promise.allSettled(
    isPipelined
      ? rows.map((row) => client.query<PlanRow>(ExplainSql(row)))
      : [],
  );
  sending.pipeline = false;
  client.release(answers.some(({ status }) => status === "rejected"));
  if (!isPipelined) {
    return Sequentially(rows, PlannedRows);
  }
  const planned: (number | null)[] = [];
  for (const [index, answer] of answers.entries()) {
    if (answer.status === "fulfilled") {
      planned.push(PlanRowsOf(answer.value));
    } else if (answer.reason instanceof DatabaseError) {
      planned.push(null);
    } else {
      planned.push(await PlannedRows(rows[index]));
    }
  }
  return planned;
}

interface Estimate {
  estimatedRows: number | null;
  estimate: EstimateSource | null;
}

/** The estimate the catalog row gives without asking the planner, if it gives one. */
function KnownEstimate(row: RelationRow): Estimate | undefined {
  if (row.analyzed && row.statistics !== null) {
    return { estimatedRows: row.statistics, estimate: "statistics" };
  }
  if (row.liveTuples !== null) {
    return { estimatedRows: row.liveTuples, estimate: "live-tuples" };
  }
  if (!row.readable) {
    return { estimatedRows: null, estimate: null };
  }
  return undefined;
}

function PlannedEstimate(planned: number | null): Estimate {
  return planned === null
    ? { estimatedRows: null, estimate: null }
    : { estimatedRows: planned, estimate: "plan" };
}

/**
 * Statistics where the relation was analyzed, else the live-tuple counter the server keeps without
 * `ANALYZE`, else the planner's estimate — which is all a view has.
 */
export async function EstimateOf(row: RelationRow): Promise<Estimate> {
  return KnownEstimate(row) ?? PlannedEstimate(await PlannedRows(row));
}

/** {@link EstimateOf} of each of `rows`, a client borrowed only when one of them needs the planner. */
async function EstimatesOf(rows: RelationRow[]): Promise<Estimate[]> {
  const unplanned = rows.filter((row) => !KnownEstimate(row));
  const planned = unplanned.length > 0 ? await PlannedRowsOf(unplanned) : [];
  return rows.map(
    (row) =>
      KnownEstimate(row) ?? PlannedEstimate(planned[unplanned.indexOf(row)]),
  );
}

/** The key registration aliases `_id` to: the same choice, over the same columns. */
export function KeyFrom(
  indexes: CatalogIndex[],
  columns: CatalogColumn[],
): RelationKey | null {
  const key = KeyOf(indexes);
  const byName = new Map(columns.map((column) => [column.name, column]));
  if (!key || !DescribeKeyColumns(key.columns, byName)) {
    return null;
  }
  return { columns: key.columns, source: key.primary ? "primary" : "unique" };
}

function SummaryOf(
  row: RelationRow,
  key: RelationKey | null,
  estimate: Estimate,
): RelationSummary {
  return {
    schema: row.schema,
    name: row.name,
    kind: KindOf(row),
    ...estimate,
    key,
    ...AccessOf(row),
    comment: row.comment,
  };
}

/** `work` over `rows` cut into reads of {@link RELATIONS_PER_READ}, results in the order of `rows`. */
async function InReads<R>(
  rows: RelationRow[],
  work: (rows: RelationRow[], oids: number[]) => Promise<R[]>,
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < rows.length; start += RELATIONS_PER_READ) {
    const read = rows.slice(start, start + RELATIONS_PER_READ);
    const oids = read.map((row) => row.oid);
    results.push(...(await work(read, oids)));
  }
  return results;
}

export async function Summarize(
  rows: RelationRow[],
): Promise<RelationSummary[]> {
  return InReads(rows, async (read, oids) => {
    const [columns, indexes, estimates] = await Promise.all([
      ReadByRelation<CatalogColumn & Related>(COLUMNS_SQL, oids),
      ReadByRelation<CatalogIndex & Related>(INDEXES_SQL, oids),
      EstimatesOf(read),
    ]);
    return read.map((row, index) =>
      SummaryOf(
        row,
        KeyFrom(indexes.get(row.oid) ?? [], columns.get(row.oid) ?? []),
        estimates[index],
      ),
    );
  });
}

function ReadOnlyOf(column: CatalogColumn, path: string): string | undefined {
  const [proposed] = AcceptedDeclarations(column);
  if (!proposed) {
    return undefined;
  }
  const descriptor = Describe(column.name, proposed.kind, column, path);
  return IsReadOnly(descriptor) ? ReadOnlyReason(descriptor) : undefined;
}

const IDENTITIES = new Map<string, ColumnDescription["identity"]>([
  ["a", "always"],
  ["d", "by default"],
]);

function DescribeColumn(
  column: CatalogColumn,
  relation: string,
): ColumnDescription {
  const accepts = AcceptedDeclarations(column).map(({ declared, lossy }) =>
    lossy ? { declared, lossy } : { declared },
  );
  const described: ColumnDescription = {
    name: column.name,
    native: column.native,
    nullable: !column.notNull,
    hasDefault: column.hasDefault,
    generated: column.generated,
    identity: IDENTITIES.get(column.identity) ?? null,
    accepts,
    comment: column.comment,
  };
  if (column.enumLabels) {
    described.enumLabels = column.enumLabels;
  }
  if (accepts.length === 0) {
    described.unsupported = UnsupportedReason(column);
  }
  const readOnly = ReadOnlyOf(column, `${relation}.${column.name}`);
  if (readOnly) {
    described.readOnly = readOnly;
  }
  return described;
}

function IndexOf(index: CatalogIndex): IndexDescription {
  return { name: index.name, columns: index.columns, unique: index.unique };
}

export function ReferenceOf(row: ReferenceRow): Reference {
  return {
    name: row.name,
    from: { relation: row.fromRelation, columns: row.fromColumns },
    to: { relation: row.toRelation, columns: row.toColumns },
  };
}

export async function ReadReferences(oid: number): Promise<ReferenceRow[]> {
  return (
    (await ReadByRelation<ReferenceRow & Related>(REFERENCES_SQL, [oid])).get(
      oid,
    ) ?? []
  );
}

export async function DescribeRows(
  rows: RelationRow[],
): Promise<RelationDescription[]> {
  return InReads(rows, async (read, oids) => {
    const [columns, indexes, references, estimates] = await Promise.all([
      ReadByRelation<CatalogColumn & Related>(COLUMNS_SQL, oids),
      ReadByRelation<CatalogIndex & Related>(INDEXES_SQL, oids),
      ReadByRelation<ReferenceRow & Related>(REFERENCES_SQL, oids),
      EstimatesOf(read),
    ]);
    return read.map((row, index) =>
      DescribeRow(
        row,
        columns.get(row.oid) ?? [],
        indexes.get(row.oid) ?? [],
        references.get(row.oid) ?? [],
        estimates[index],
      ),
    );
  });
}

function DescribeRow(
  row: RelationRow,
  columns: CatalogColumn[],
  indexes: CatalogIndex[],
  references: ReferenceRow[],
  estimate: Estimate,
): RelationDescription {
  const relation = RelationName(row);
  return {
    ...SummaryOf(row, KeyFrom(indexes, columns), estimate),
    columns: columns.map((column) => DescribeColumn(column, relation)),
    indexes: indexes.filter((index) => index.columns.length > 0).map(IndexOf),
    references: references
      .filter((reference) => reference.fromRelation === relation)
      .map(ReferenceOf),
    referencedBy: references
      .filter((reference) => reference.toRelation === relation)
      .map(ReferenceOf),
  };
}
