import type {
  FanOut,
  InboundProfile,
  Measure,
  ProfileRequest,
  Reference,
  ReferenceProfile,
  RelationProfile,
  RowCount,
} from "@antelopejs/interface-database-catalog";

import {
  type ColumnRoles,
  Profiled,
  type ProfiledColumn,
  ProfileColumn,
} from "./external-column-profile";
import {
  type CatalogColumn,
  ReadColumns,
  ReadIndexes,
} from "./external-catalog";
import {
  EstimateOf,
  KeyFrom,
  ReadNamedRelationRows,
  ReadReferences,
  ReferenceOf,
  type ReferenceRow,
  RelationName,
} from "./external-discovery";
import type { RelationRow } from "./external-access";
import {
  FirstRow,
  type MeasureSession,
  ValueOf,
  WithMeasures,
} from "./external-measures";
import {
  SAMPLE_THRESHOLD_ROWS,
  type Source,
  SourceFor,
} from "./external-sample";
import { QualifiedName } from "./identifier";
import { QuoteIdentifier } from "./sql";

interface CountRow {
  rows: number;
}

interface FanOutRow {
  average: number | null;
  max: number | null;
  parentsWithoutChildren: number;
}

async function CountRows(
  session: MeasureSession,
  row: RelationRow,
  estimate: number | null,
): Promise<Measure<RowCount>> {
  if (estimate !== null && estimate > SAMPLE_THRESHOLD_ROWS) {
    return { status: "ok", value: { rows: estimate, exact: false } };
  }
  const measured = await session.measure<CountRow>(
    `SELECT count(*)::float8 AS rows FROM ${QualifiedName(row.schema, row.name)}`,
  );
  return FirstRow(measured, (counted) => ({ rows: counted.rows, exact: true }));
}

/** Rows every column measure reads: the relation's own count, or the sample's. */
async function MeasuredRows(
  session: MeasureSession,
  source: Source,
  counted: Measure<RowCount>,
): Promise<number | undefined> {
  if (!source.sample) {
    return ValueOf(counted)?.rows;
  }
  const measured = await session.measure<CountRow>(
    `SELECT count(*)::float8 AS rows FROM ${source.from}`,
  );
  const rows = ValueOf(measured)?.[0]?.rows;
  source.sample.rows = rows ?? 0;
  return rows;
}

function ColumnTuple(alias: string, columns: string[]): string {
  return `(${columns.map((column) => `${alias}.${QuoteIdentifier(column)}`).join(", ")})`;
}

function FanOutSql(row: ReferenceRow): string {
  const { fromTable: child, toTable: parent } = row;
  const childKey = ColumnTuple("c", row.fromColumns);
  const parentKey = ColumnTuple("p", row.toColumns);
  const filled = row.fromColumns
    .map((column) => `c.${QuoteIdentifier(column)} IS NOT NULL`)
    .join(" AND ");
  return `SELECT
    (SELECT avg(n) FROM (SELECT count(*) AS n FROM ${child} AS c WHERE ${filled} GROUP BY ${childKey}) g)::float8 AS average,
    (SELECT max(n) FROM (SELECT count(*) AS n FROM ${child} AS c WHERE ${filled} GROUP BY ${childKey}) g)::float8 AS max,
    (SELECT count(*) FROM ${parent} AS p WHERE NOT EXISTS (
      SELECT 1 FROM ${child} AS c WHERE ${childKey} = ${parentKey}))::float8 AS "parentsWithoutChildren"`;
}

async function ProfileReference(
  session: MeasureSession,
  row: ReferenceRow,
): Promise<ReferenceProfile> {
  const measured = await session.measure<FanOutRow>(FanOutSql(row));
  const fanOut = FirstRow<FanOutRow, FanOut>(measured, (counted) => ({
    average: counted.average ?? 0,
    max: counted.max ?? 0,
    parentsWithoutChildren: counted.parentsWithoutChildren,
  }));
  return { reference: ReferenceOf(row), fanOut };
}

async function Inbound(references: Reference[]): Promise<InboundProfile[]> {
  const rows = await ReadNamedRelationRows(
    references.map((reference) => reference.from.relation),
  );
  const byName = new Map(rows.map((row) => [RelationName(row), row]));
  return Promise.all(
    references.map(async (reference) => {
      const row = byName.get(reference.from.relation);
      const estimate = row ? (await EstimateOf(row)).estimatedRows : null;
      return { reference, estimatedRows: estimate };
    }),
  );
}

/** The relation, refused when it does not exist or the connected role cannot read it. */
export async function NamedRow(relation: string): Promise<RelationRow> {
  const [row] = await ReadNamedRelationRows([relation]);
  if (!row) {
    throw new Error(
      `Relation '${relation}' does not exist, or the connected role cannot see it`,
    );
  }
  if (!row.readable) {
    throw new Error(
      `Relation '${relation}' cannot be read by the connected role`,
    );
  }
  return row;
}

/** The catalog columns the request asked for, refusing any name the relation does not have. */
export function RequestedColumns(
  columns: CatalogColumn[],
  request: ProfileRequest,
): CatalogColumn[] {
  const unknown = (request.columns ?? []).filter(
    (name) => !columns.some((column) => column.name === name),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Relation '${request.relation}' has no column ${unknown.join(", ")}`,
    );
  }
  return columns.filter(
    (column) => !request.columns || request.columns.includes(column.name),
  );
}

/** Everything a profile needs from the catalog, read before its transaction opens. */
interface ProfilePlan {
  relation: string;
  row: RelationRow;
  estimate: number | null;
  source: Source;
  columns: ProfiledColumn[];
  outgoing: ReferenceRow[];
  inbound: InboundProfile[];
  roles: ColumnRoles;
}

async function PlanProfile(request: ProfileRequest): Promise<ProfilePlan> {
  const row = await NamedRow(request.relation);
  const relation = RelationName(row);
  const [columns, indexes, referenceRows] = await Promise.all([
    ReadColumns(row.oid),
    ReadIndexes(row.oid),
    ReadReferences(row.oid),
  ]);
  const outgoing = referenceRows.filter(
    ({ fromRelation }) => fromRelation === relation,
  );
  const { estimatedRows } = await EstimateOf(row);
  return {
    relation,
    row,
    estimate: estimatedRows,
    source: SourceFor(row, estimatedRows),
    columns: RequestedColumns(columns, request)
      .map(Profiled)
      .filter((column): column is ProfiledColumn => column !== undefined),
    outgoing,
    inbound: await Inbound(
      referenceRows
        .filter(({ toRelation }) => toRelation === relation)
        .map(ReferenceOf),
    ),
    roles: {
      keys: new Set(KeyFrom(indexes, columns)?.columns ?? []),
      references: new Set(outgoing.flatMap(({ fromColumns }) => fromColumns)),
    },
  };
}

/**
 * Aggregates over one relation, in one read-only transaction. A relation estimated above
 * {@link SAMPLE_THRESHOLD_ROWS} is sampled; a value is named only as a category.
 */
export async function ProfileRelation(
  request: ProfileRequest,
): Promise<RelationProfile> {
  const plan = await PlanProfile(request);
  return WithMeasures(async (session) => {
    const rows = await CountRows(session, plan.row, plan.estimate);
    const measured = await MeasuredRows(session, plan.source, rows);
    const [columns, references] = await Promise.all([
      Promise.all(
        plan.columns.map((column) =>
          ProfileColumn(session, column, plan.source, measured, plan.roles),
        ),
      ),
      Promise.all(
        plan.outgoing.map((reference) => ProfileReference(session, reference)),
      ),
    ]);
    return {
      relation: plan.relation,
      rows,
      sample: plan.source.sample,
      columns,
      references,
      inbound: plan.inbound,
    };
  });
}
