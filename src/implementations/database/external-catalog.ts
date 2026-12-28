import type { QueryResultRow } from "pg";

import { Query } from "../../connection";
import { RELATION_KINDS } from "./external-access";

/** One column of a relation the adapter did not create, as `pg_catalog` describes it. */
export interface CatalogColumn {
  name: string;
  /** The column's type as `format_type` spells it, modifiers included. */
  native: string;
  /** The type's own name, after resolving a domain to its base type. */
  typname: string;
  /** `format_type` of the base type, schema-qualified where `search_path` would need it. */
  castType: string;
  typtype: string;
  category: string;
  /** Whether its collation finds two different texts equal, as a case-insensitive one does. */
  foldsText: boolean;
  /** The element type's name, for an array. */
  element: string | null;
  notNull: boolean;
  hasDefault: boolean;
  generated: boolean;
  identity: string;
  comment: string | null;
  /** An enum's labels in their sort order, after resolving a domain to its base type. */
  enumLabels: string[] | null;
}

export interface CatalogIndex {
  name: string;
  primary: boolean;
  unique: boolean;
  btree: boolean;
  total: boolean;
  notNull: boolean;
  columns: string[];
}

/**
 * What registration knows about a relation it reads and never alters.
 *
 * `key` is the primary key's columns, else those of the unique index that identifies a row as one
 * would; absent when neither exists, which is every view, materialized view and foreign table.
 * `indexes` lists each usable btree index's leading columns, for the declared-index warning.
 */
export interface CatalogRelation {
  kind: string;
  readable: boolean;
  columns: CatalogColumn[];
  key?: string[];
  keyName?: string;
  indexes: string[][];
}

interface RelationRow {
  ordinal: number;
  oid: number;
  kind: string;
  readable: boolean;
}

export interface Related {
  relid: number;
}

const RELATION_SQL = `
  SELECT d.ordinal::int AS ordinal, c.oid, c.relkind AS kind, has_table_privilege(c.oid, 'SELECT') AS readable
  FROM unnest($2::name[]) WITH ORDINALITY d(name, ordinal)
  JOIN pg_class c ON c.relname = d.name
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind IN ${RELATION_KINDS}`;

export const COLUMNS_SQL = `
  SELECT a.attrelid AS relid, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS native,
    b.typname, format_type(b.oid, NULL) AS "castType", b.typtype, b.typcategory AS category,
    EXISTS (
      SELECT 1 FROM pg_collation o WHERE o.oid = a.attcollation AND NOT o.collisdeterministic
    ) AS "foldsText",
    e.typname AS element, a.attnotnull AS "notNull", a.atthasdef AS "hasDefault",
    a.attgenerated <> '' AS generated, a.attidentity AS identity,
    col_description(a.attrelid, a.attnum) AS comment,
    CASE WHEN b.typtype = 'e' THEN ARRAY(
      SELECT l.enumlabel::text FROM pg_enum l WHERE l.enumtypid = b.oid ORDER BY l.enumsortorder
    ) END AS "enumLabels"
  FROM pg_attribute a
  JOIN pg_type t ON t.oid = a.atttypid
  JOIN LATERAL (
    WITH RECURSIVE base AS (
      SELECT t.oid, t.typtype, t.typbasetype
      UNION ALL
      SELECT n.oid, n.typtype, n.typbasetype
      FROM base JOIN pg_type n ON n.oid = base.typbasetype
      WHERE base.typtype = 'd'
    )
    SELECT oid FROM base WHERE typtype <> 'd'
  ) resolved ON true
  JOIN pg_type b ON b.oid = resolved.oid
  LEFT JOIN pg_type e ON e.oid = b.typelem AND b.typcategory = 'A'
  WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY a.attrelid, a.attnum`;

export const INDEXES_SQL = `
  SELECT x.indrelid AS relid, i.relname AS name, x.indisprimary AS primary, x.indisunique AS unique,
    m.amname = 'btree' AS btree,
    x.indisvalid AND x.indpred IS NULL AND x.indexprs IS NULL AS total,
    NOT EXISTS (
      SELECT 1 FROM unnest((x.indkey::int2[])[0:x.indnkeyatts - 1]) k(n)
      JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.n
      WHERE NOT a.attnotnull
    ) AS "notNull",
    ARRAY(
      SELECT a.attname::text
      FROM unnest((x.indkey::int2[])[0:x.indnkeyatts - 1]) WITH ORDINALITY k(n, o)
      JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.n
      ORDER BY k.o
    ) AS columns
  FROM pg_index x
  JOIN pg_class i ON i.oid = x.indexrelid
  JOIN pg_am m ON m.oid = i.relam
  WHERE x.indrelid = ANY($1::oid[])
  ORDER BY x.indrelid, i.relname`;

/** A unique index that names a row as a primary key does: total, and over `NOT NULL` columns. */
function IsCandidateKey(index: CatalogIndex): boolean {
  return index.unique && index.total && index.notNull;
}

/** Fewest columns first, then by name, so the same catalog always yields the same key. */
function ByKeyPreference(left: CatalogIndex, right: CatalogIndex): number {
  const width = left.columns.length - right.columns.length;
  return width !== 0 ? width : left.name.localeCompare(right.name);
}

/** The primary key, else the preferred candidate key, else nothing. */
export function KeyOf(indexes: CatalogIndex[]): CatalogIndex | undefined {
  const primary = indexes.find((index) => index.primary);
  if (primary) {
    return primary;
  }
  return indexes.filter(IsCandidateKey).sort(ByKeyPreference)[0];
}

function ServingIndexes(indexes: CatalogIndex[]): string[][] {
  return indexes
    .filter((index) => index.btree && index.total)
    .map((index) => index.columns);
}

/** Each relation's rows of one catalog query over all of `oids`, in the query's order. */
export async function ReadByRelation<Row extends QueryResultRow & Related>(
  sql: string,
  oids: number[],
): Promise<Map<number, Omit<Row, "relid">[]>> {
  const byRelation = new Map<number, Omit<Row, "relid">[]>(
    oids.map((oid) => [oid, []]),
  );
  for (const { relid, ...row } of (await Query<Row>(sql, [oids])).rows) {
    byRelation.get(relid)?.push(row);
  }
  return byRelation;
}

export async function ReadColumns(oid: number): Promise<CatalogColumn[]> {
  return (
    (await ReadByRelation<CatalogColumn & Related>(COLUMNS_SQL, [oid])).get(
      oid,
    ) ?? []
  );
}

export async function ReadIndexes(oid: number): Promise<CatalogIndex[]> {
  return (
    (await ReadByRelation<CatalogIndex & Related>(INDEXES_SQL, [oid])).get(
      oid,
    ) ?? []
  );
}

/**
 * Reads the relation the schema has under each of `relationNames`, at the same position: its
 * columns, key and indexes out of `pg_catalog`, or nothing when the schema has no relation of that
 * name. Three queries read them all, and only the catalog, which a role with `USAGE` on the schema
 * may read.
 */
export async function ReadRelations(
  schemaName: string,
  relationNames: string[],
): Promise<(CatalogRelation | undefined)[]> {
  const found = await Query<RelationRow>(RELATION_SQL, [
    schemaName,
    relationNames,
  ]);
  const oids = found.rows.map((relation) => relation.oid);
  const columns = await ReadByRelation<CatalogColumn & Related>(
    COLUMNS_SQL,
    oids,
  );
  const indexes = await ReadByRelation<CatalogIndex & Related>(
    INDEXES_SQL,
    oids,
  );
  const relations: (CatalogRelation | undefined)[] = relationNames.map(
    () => undefined,
  );
  for (const relation of found.rows) {
    const served = indexes.get(relation.oid) ?? [];
    const key = KeyOf(served);
    relations[relation.ordinal - 1] = {
      kind: relation.kind,
      readable: relation.readable,
      columns: columns.get(relation.oid) ?? [],
      key: key?.columns,
      keyName: key?.name,
      indexes: ServingIndexes(served),
    };
  }
  return relations;
}
