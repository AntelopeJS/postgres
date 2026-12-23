import { expect } from "chai";
import { DatabaseError, type PoolClient } from "pg";
import { Schema } from "@antelopejs/interface-database/schema";

import { AcquireClient, GetPool, Query, QueryRead } from "../connection";
import { QuoteIdentifier } from "../implementations/database/sql";
import {
  QualifiedName,
  SchemaName,
  TableReference,
} from "../implementations/database/identifier";
import { WaitForIndexes } from "../implementations/database/schema";

interface Entry {
  _id: string;
  value: number;
}

interface Tables {
  logs: Entry;
  writes: Entry;
}

interface Session {
  pid: number;
  workers: string;
}

const SCHEMA_ID = "shared_memory";
const ROW_COUNT = 300_000;
const SEED_TIMEOUT_MS = 60_000;
const DISK_FULL = "53100";
const OUT_OF_MEMORY = "53200";
const SESSION_SQL =
  "SELECT pg_backend_pid() AS pid, current_setting('max_parallel_workers_per_gather') AS workers";
const FILL_SQL =
  "COPY (SELECT) TO PROGRAM 'dd if=/dev/zero of=/dev/shm/full bs=64k 2>/dev/null; true'";
const EMPTY_SQL = "COPY (SELECT) TO PROGRAM 'rm -f /dev/shm/full'";

let schema: Schema<Tables>;
let logs: string;
let attempts: string;

function InSchema(name: string): string {
  return QualifiedName(SchemaName(SCHEMA_ID), name);
}

async function Seed(): Promise<void> {
  await Query(
    `DROP SCHEMA IF EXISTS ${QuoteIdentifier(SchemaName(SCHEMA_ID))} CASCADE`,
  );
  schema = new Schema<Tables>(SCHEMA_ID, {
    logs: { fields: { value: "number" }, indexes: {} },
    writes: { fields: { value: "number" }, indexes: {} },
  });
  await WaitForIndexes(SCHEMA_ID);
  logs = TableReference(SCHEMA_ID, "logs");
  attempts = InSchema("attempts");
  await Query(
    `INSERT INTO ${logs} (_id, value) SELECT n::text, n FROM generate_series(1, ${ROW_COUNT}) AS n`,
  );
  await Query(`ANALYZE ${logs}`);
  await Query(`CREATE SEQUENCE ${attempts}`);
  await Query(`CREATE FUNCTION ${InSchema("refuse")}(code text) RETURNS int LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM nextval('${attempts}');
      RAISE EXCEPTION 'refused' USING ERRCODE = code;
    END $$`);
  await Query(`CREATE FUNCTION ${InSchema("refuse_after_count")}() RETURNS int LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM nextval('${attempts}');
      PERFORM count(*) FROM ${logs};
      RAISE EXCEPTION '%', pg_backend_pid();
    END $$`);
  await Query(`CREATE FUNCTION ${InSchema("count_first")}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM nextval('${attempts}');
      PERFORM count(*) FROM ${logs};
      RETURN NEW;
    END $$`);
  await Query(
    `CREATE TRIGGER count_first BEFORE INSERT ON ${TableReference(SCHEMA_ID, "writes")} FOR EACH ROW EXECUTE FUNCTION ${InSchema("count_first")}()`,
  );
}

async function Refusal(work: Promise<unknown>): Promise<DatabaseError> {
  const outcome: unknown = await work.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(outcome instanceof DatabaseError)) {
    throw new Error(`expected a database error, received ${String(outcome)}`);
  }
  return outcome;
}

/** How many times the server ran the work, counted by a sequence, which no rollback resets. */
async function AttemptsOf(work: () => Promise<void>): Promise<number> {
  await Query(`ALTER SEQUENCE ${attempts} RESTART`);
  await work();
  const result = await Query<{ next: string }>(
    `SELECT nextval('${attempts}') AS next`,
  );
  return Number(result.rows[0].next) - 1;
}

/** Leaves the pool one client to lend, as a pool whose `max` is 1 would. */
async function WithOneClient(work: () => Promise<void>): Promise<void> {
  const held: PoolClient[] = [];
  try {
    while (held.length < GetPool().options.max - 1) {
      held.push(await AcquireClient());
    }
    await work();
  } finally {
    for (const client of held) {
      client.release();
    }
  }
}

async function CurrentSession(): Promise<Session> {
  return (await Query<Session>(SESSION_SQL)).rows[0];
}

describe("a read PostgreSQL refuses for lack of shared memory", () => {
  before(async function () {
    this.timeout(SEED_TIMEOUT_MS);
    await Seed();
  });

  it("does not resend a read refused for a full disk", async () => {
    const sent = await AttemptsOf(async () => {
      const refusal = await Refusal(
        QueryRead(`SELECT ${InSchema("refuse")}($1)`, [DISK_FULL]),
      );
      expect(refusal.code).to.equal(DISK_FULL);
      expect(refusal.message).to.equal("refused");
    });
    expect(sent).to.equal(1);
  });

  it("does not resend a read refused for another lack of resources", async () => {
    const sent = await AttemptsOf(async () => {
      const refusal = await Refusal(
        QueryRead(`SELECT ${InSchema("refuse")}($1)`, [OUT_OF_MEMORY]),
      );
      expect(refusal.code).to.equal(OUT_OF_MEMORY);
    });
    expect(sent).to.equal(1);
  });

  describe("while the shared memory is full", () => {
    before(async function () {
      if (process.env.PG_TEST_URL) {
        this.skip();
      }
      await Query(FILL_SQL);
      const refusal = await Refusal(Query(`SELECT count(*) FROM ${logs}`));
      expect(refusal.code).to.equal(DISK_FULL);
    });

    after(async () => {
      if (!process.env.PG_TEST_URL) {
        await Query(EMPTY_SQL);
      }
    });

    it("answers the read", async () => {
      const count = await schema.instance().table("logs").count().run();
      expect(count).to.equal(ROW_COUNT);
    });

    it("answers on the pool's only client and leaves it the server's setting", async () => {
      const { workers } = await CurrentSession();
      await WithOneClient(async () => {
        const read = await QueryRead<{ pid: number; count: number }>(
          `SELECT pg_backend_pid() AS pid, (SELECT count(*)::int FROM ${logs}) AS count`,
        );
        const [{ pid, count }] = read.rows;
        expect(count).to.equal(ROW_COUNT);
        expect(await CurrentSession()).to.deep.equal({ pid, workers });
      });
    });

    it("answers the second refusal, and leaves its client the server's setting", async () => {
      const { workers } = await CurrentSession();
      const sent = await AttemptsOf(() =>
        WithOneClient(async () => {
          const refusal = await Refusal(
            QueryRead(`SELECT ${InSchema("refuse_after_count")}()`),
          );
          const pid = Number(refusal.message);
          expect(await CurrentSession()).to.deep.equal({ pid, workers });
        }),
      );
      expect(sent).to.equal(2);
    });

    it("does not resend a write", async () => {
      const sent = await AttemptsOf(async () => {
        const refusal = await Refusal(
          schema
            .instance()
            .table("writes")
            .insert({ _id: "one", value: 1 })
            .run(),
        );
        expect(refusal.code).to.equal(DISK_FULL);
        expect(refusal.file).to.equal("dsm_impl.c");
      });
      expect(sent).to.equal(1);
    });
  });
});
