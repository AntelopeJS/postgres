import type { ClientBase, QueryResultRow } from "pg";

import type { ActualColumn, ActualIndex, ActualTable } from "./convergence";

interface ColumnRow extends ActualColumn, QueryResultRow {
  table: string;
}

interface IndexRow extends QueryResultRow {
  table: string;
  name: string;
  signature: string | null;
  valid: boolean;
}

interface FoundTable extends ActualTable {
  readonly columns: ActualColumn[];
  readonly indexes: ActualIndex[];
}

const COLUMNS_SQL = `
  SELECT c.relname AS "table", a.attname AS name,
    format_type(a.atttypid, a.atttypmod) AS type
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = ANY($2) AND c.relkind = 'r'
    AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY a.attnum`;

const INDEXES_SQL = `
  SELECT t.relname AS "table", c.relname AS name,
    obj_description(c.oid, 'pg_class') AS signature, i.indisvalid AS valid
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = $1 AND t.relname = ANY($2) AND NOT i.indisprimary`;

function ReadIndex(row: IndexRow): ActualIndex {
  return {
    name: row.name,
    signature: row.signature ?? undefined,
    valid: row.valid,
  };
}

/**
 * Reads the columns and secondary indexes of a schema's tables out of `pg_catalog`, in one query
 * each however many tables there are, and answers them in the order of `tableNames`.
 *
 * A table that does not exist reads back as an empty column list rather than an
 * error, which is how the planner spells "create it". The column query is
 * restricted to `relkind = 'r'`, so a name occupied by a view, a materialized view or a
 * partitioned table reads back as absent too, its indexes included. `CREATE TABLE IF NOT EXISTS`
 * then skips that name without an error, and only the index phase can fail on it.
 *
 * It reads through the client that holds the convergence lock, so the catalog it reports is the
 * one that client then converges, and a one-connection pool cannot wait on itself.
 */
export async function ReadTables(
  client: ClientBase,
  schemaName: string,
  tableNames: readonly string[],
): Promise<ActualTable[]> {
  if (tableNames.length === 0) {
    return [];
  }
  const columns = await client.query<ColumnRow>(COLUMNS_SQL, [
    schemaName,
    tableNames,
  ]);
  const found = new Map<string, FoundTable>();
  for (const row of columns.rows) {
    const table = found.get(row.table) ?? { columns: [], indexes: [] };
    table.columns.push(row);
    found.set(row.table, table);
  }
  if (found.size > 0) {
    const indexes = await client.query<IndexRow>(INDEXES_SQL, [
      schemaName,
      [...found.keys()],
    ]);
    for (const row of indexes.rows) {
      found.get(row.table)?.indexes.push(ReadIndex(row));
    }
  }
  return tableNames.map(
    (name) => found.get(name) ?? { columns: [], indexes: [] },
  );
}
