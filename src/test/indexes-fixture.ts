import { expect } from "chai";
import type { PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { Logger } from "../logger";
import { AcquireClient, Query } from "../connection";
import { ParseSchema } from "../implementations/database/fields";
import { QuoteIdentifier } from "../implementations/database/sql";
import { ConvergeTables } from "../implementations/database/migrate";
import { BuildIndexes } from "../implementations/database/index-phase";
import { WaitForIndexes } from "../implementations/database/schema";
import {
  QualifiedName,
  SchemaName,
} from "../implementations/database/identifier";

export interface CatalogIndex {
  name: string;
  definition: string;
  signature: string | null;
  valid: boolean;
  unique: boolean;
  oid: number;
}

export const FIELDS: SchemaDefinition["items"]["fields"] = {
  sku: "string",
  price: "number",
};

export const DEFINITION: SchemaDefinition = {
  items: {
    fields: FIELDS,
    indexes: { sku: { crossInstance: true }, price: {} },
  },
};

export const UNINDEXED: SchemaDefinition = {
  items: { fields: FIELDS, indexes: {} },
};

export const DECLARED_INDEXES = ["items_price", "items_sku", "items_sku__g"];

const CATALOG_SQL = `
  SELECT c.relname AS name, pg_get_indexdef(c.oid) AS definition,
    obj_description(c.oid, 'pg_class') AS signature,
    i.indisvalid AS valid, i.indisunique AS "unique", c.oid::int AS oid
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND NOT i.indisprimary
  ORDER BY c.relname`;

const POLL_MS = 20;
const POLL_ATTEMPTS = 250;

export async function Catalog(schemaId: string): Promise<CatalogIndex[]> {
  const result = await Query<CatalogIndex>(CATALOG_SQL, [SchemaName(schemaId)]);
  return result.rows;
}

export async function Sync(
  schemaId: string,
  definition: SchemaDefinition = DEFINITION,
): Promise<void> {
  const model = ParseSchema(schemaId, definition);
  const plans = await ConvergeTables(schemaId, definition, model);
  await BuildIndexes(schemaId, plans);
}

export async function Reset(schemaId: string): Promise<void> {
  const name = QuoteIdentifier(SchemaName(schemaId));
  await Query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
}

/** Registers a schema, waits for its indexes, and creates each named instance. */
export async function DefineSchema<T>(
  schemaId: string,
  definition: SchemaDefinition,
  instances: readonly string[] = [],
): Promise<Schema<T>> {
  const schema = new Schema<T>(schemaId, definition);
  await WaitForIndexes(schemaId);
  for (const instance of instances) {
    await schema.createInstance(instance).run();
  }
  return schema;
}

export function Items(schemaId: string): string {
  return QualifiedName(SchemaName(schemaId), "items");
}

export async function WaitUntil(
  condition: () => Promise<boolean>,
): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    if (await condition()) {
      return;
    }
    await delay(POLL_MS);
  }
  expect.fail("the condition never held");
}

export async function HoldWrites(schemaId: string): Promise<PoolClient> {
  const client = await AcquireClient();
  await client.query("BEGIN");
  await client.query(`LOCK TABLE ${Items(schemaId)} IN ROW EXCLUSIVE MODE`);
  return client;
}

export async function ReleaseWrites(client: PoolClient): Promise<void> {
  await client.query("COMMIT");
  client.release();
}

/** Defines a schema whose index build waits for the answered client to let its writes go. */
export async function BlockedBuild<T = object>(
  schemaId: string,
  definition: SchemaDefinition = DEFINITION,
): Promise<{ schema: Schema<T>; writes: PoolClient }> {
  await Reset(schemaId);
  await Sync(schemaId, UNINDEXED);
  const writes = await HoldWrites(schemaId);
  const schema = new Schema<T>(schemaId, definition);
  await WaitUntil(async () => (await Catalog(schemaId)).length > 0);
  return { schema, writes };
}

/** Asserts that the schema's catalog holds exactly the expected valid indexes. */
export async function expectIndexesBuilt(
  schemaId: string,
  names: readonly string[] = DECLARED_INDEXES,
): Promise<CatalogIndex[]> {
  const indexes = await Catalog(schemaId);
  expect(indexes.map((index) => index.name)).to.deep.equal(names);
  expect(indexes.every((index) => index.valid)).to.equal(true);
  return indexes;
}

async function CaptureLogs(
  level: "Warn" | "Error",
  work: () => Promise<void>,
): Promise<string[]> {
  const lines: string[] = [];
  const original = Logger[level].bind(Logger);
  Logger[level] = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await work();
  } finally {
    Logger[level] = original;
  }
  return lines;
}

export function CaptureWarnings(work: () => Promise<void>): Promise<string[]> {
  return CaptureLogs("Warn", work);
}

/** Runs work and answers what it logged as errors, which is how an index phase that fails reports. */
export function CaptureErrors(work: () => Promise<void>): Promise<string[]> {
  return CaptureLogs("Error", work);
}
