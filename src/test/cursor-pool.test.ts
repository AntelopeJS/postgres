import { expect } from "chai";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { GetOptions } from "../config";
import { Connect, Disconnect } from "../connection";
import { StartReaper } from "../implementations/database/reaper";
import { Schemas, WaitForIndexes } from "../implementations/database/schema";

interface Tables {
  items: { _id?: string; name: string };
}

const SCHEMA_ID = "cursor_pool";
const DEFINITION: SchemaDefinition = {
  items: { fields: { name: "string" }, indexes: {} },
};
const POOL_MAX = 2;
const LOOPS = POOL_MAX + 1;
const ROWS = 3;
const IDLE_TIMEOUT_MS = 60_000;
const DEADLINE_MS = 5_000;
const STALLED = "stalled";

const table = new Schema<Tables>(SCHEMA_ID, DEFINITION)
  .instance()
  .table("items");

async function ReadInsideLoop(): Promise<number> {
  let read = 0;
  for await (const row of table) {
    const again = await table.get(row._id ?? "").run();
    read += again ? 1 : 0;
  }
  return read;
}

function Deadline(): Promise<string> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(STALLED), DEADLINE_MS).unref();
  });
}

describe("cursors iterated in parallel, with a read inside each loop", () => {
  it("finish with more loops than the pool has clients, where a cursor that gives its client back only on the read after its last batch stalls them until the idle reclaim", async () => {
    const options = GetOptions();
    await Disconnect();
    try {
      await Connect({
        ...options,
        pool: { ...options.pool, max: POOL_MAX },
        cursorIdleTimeoutMs: IDLE_TIMEOUT_MS,
      });
      await Schemas.register(SCHEMA_ID, DEFINITION);
      await WaitForIndexes(SCHEMA_ID);
      await table.delete().run();
      await table
        .insert(Array.from({ length: ROWS }, (_, n) => ({ name: `n${n}` })))
        .run();

      const loops = Promise.all(
        Array.from({ length: LOOPS }, () => ReadInsideLoop().catch(String)),
      );
      expect(await Promise.race([loops, Deadline()])).to.deep.equal(
        Array.from({ length: LOOPS }, () => ROWS),
      );
    } finally {
      await Disconnect();
      await Connect(options);
      StartReaper();
    }
  });
});
