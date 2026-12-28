import type { QueryResultRow } from "pg";
import { setImmediate as endOfTurn } from "node:timers/promises";

import type { ActualColumn, ActualIndex, ActualTable } from "./convergence";
import { TextArray } from "./jsonb";
import { QuoteLiteral } from "./sql";
import { AcquireClient } from "../../connection";

/** A schema's tables by name, as the catalog held them while nothing was converging the schema. */
type SchemaTables = ReadonlyMap<string, ActualTable>;

/** Answers a schema's tables, or nothing where they have to be read under the schema's own lock. */
export type SharedRead = (
  schemaName: string,
) => Promise<SchemaTables | undefined>;

interface IndexEntry extends Omit<ActualIndex, "signature"> {
  signature: string | null;
}

/** A schema whose lock nobody held, or, with a `table`, one table of a schema that was asked for. */
interface SharedRow extends QueryResultRow {
  schema: string;
  table?: string;
  columns?: ActualColumn[] | null;
  indexes?: IndexEntry[] | null;
}

type Answers = ReadonlyMap<string, SchemaTables>;

/** The schemas one message reads: `names` grows until the turn of the event loop ends. */
interface Batch {
  readonly names: string[];
  readonly answers: Promise<Answers>;
}

const NO_ANSWERS: Answers = new Map();

/** The schemas whose lock under `namespace` no session holds. */
function UnlockedSql(namespace: string, schemas: string): string {
  return `SELECT name AS "schema" FROM unnest(${schemas}) AS name
    WHERE NOT EXISTS (
      SELECT FROM pg_locks l
      JOIN pg_database d ON d.oid = l.database
      WHERE d.datname = current_database() AND l.locktype = 'advisory' AND l.objsubid = 1
        AND l.mode = 'ExclusiveLock' AND l.granted
        AND (l.classid::bigint << 32 | l.objid::bigint) = hashtextextended(${QuoteLiteral(namespace)} || name, 0))`;
}

function TablesSql(schemas: string): string {
  return `SELECT n.nspname AS "schema", t.relname AS "table",
      (SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) ORDER BY a.attnum)
        FROM pg_attribute a
        WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      (SELECT json_agg(json_build_object('name', c.relname, 'signature', obj_description(c.oid, 'pg_class'), 'valid', i.indisvalid))
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = t.oid AND NOT i.indisprimary) AS indexes
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE t.relkind = 'r' AND n.nspname = ANY (${schemas})`;
}

/** The locks are looked at first and on their own, so that the read sees what the last holder committed. */
function ReadSql(namespace: string, names: readonly string[]): string {
  const schemas = TextArray(names);
  return [
    "BEGIN ISOLATION LEVEL READ COMMITTED",
    "SET LOCAL statement_timeout = 0",
    UnlockedSql(namespace, schemas),
    TablesSql(schemas),
    "COMMIT",
  ].join(";\n");
}

function Tables(rows: readonly SharedRow[]): Answers {
  const answers = new Map<string, Map<string, ActualTable>>();
  for (const { schema, table, columns, indexes } of rows) {
    if (table === undefined) {
      answers.set(schema, new Map());
      continue;
    }
    answers.get(schema)?.set(table, {
      columns: columns ?? [],
      indexes: (indexes ?? []).map((index) => ({
        ...index,
        signature: index.signature ?? undefined,
      })),
    });
  }
  return answers;
}

async function ReadSchemas(
  namespace: string,
  names: readonly string[],
): Promise<Answers> {
  const client = await AcquireClient();
  try {
    const answer = await client.query<SharedRow>(ReadSql(namespace, names));
    client.release();
    return Tables([answer].flat().flatMap((result) => result.rows));
  } catch (err) {
    client.release(true);
    throw err;
  }
}

/**
 * Makes the read that every schema asking in the same turn of the event loop shares, in one message
 * however many ask, so that a start where nothing changed does not converge its schemas one by one.
 *
 * A convergence holds the schema's advisory lock under `namespace`, so a schema whose lock is held
 * gets no answer, and the tables of any other are what its convergence would have read. The read
 * takes no advisory lock itself: a process that found one held would keep indexes it has to drop.
 * A read that fails answers nothing, and the convergence of each schema then says why.
 */
export function ShareReads(namespace: string): SharedRead {
  let open: Batch | undefined;

  function OpenBatch(): Batch {
    const names: string[] = [];
    const answers = endOfTurn()
      .then(() => {
        open = undefined;
        return ReadSchemas(namespace, names);
      })
      .catch(() => NO_ANSWERS);
    return { names, answers };
  }

  return async (schemaName) => {
    open ??= OpenBatch();
    const { names, answers } = open;
    names.push(schemaName);
    return (await answers).get(schemaName);
  };
}
