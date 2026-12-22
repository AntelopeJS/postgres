import { expect } from "chai";
import type { PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { WithOptions } from "./unit/spec-fixture";
import { AcquireClient, Query } from "../connection";
import { ReapOnce } from "../implementations/database/reaper";
import { WaitForIndexes } from "../implementations/database/schema";
import { EnsureTriggers } from "../implementations/database/migrate";
import { EnsureListening } from "../implementations/database/listener";
import { RegisteredOrigin } from "../implementations/database/selection";
import {
  CloseOneFeed,
  type FeedEnvironment,
  type FeedReader,
  ReadFeedEvents,
} from "../implementations/database/feeds";
import {
  QualifiedName,
  SchemaName,
  TableName,
} from "../implementations/database/identifier";

interface Order {
  _id: string;
  name: string;
}

interface Tables {
  orders: Order;
  audits: Order;
}

interface PlanNode {
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}

interface ExplainRow {
  "QUERY PLAN": [{ Plan: PlanNode }];
}

interface Poll {
  sql: string;
  params: unknown[];
}

type PollRow = Awaited<ReturnType<FeedReader>>["rows"][number];

const SCHEMA_ID = "feed_instances";
const QUIET = "quiet";
const BUSY = "busy";
const BUSY_ROWS = 50;
const POLL_DEADLINE_MS = 5000;
const TICK_MS = 5;
const POLL_INTERVAL_MS = 10;
const BATCH_SIZE = 2;
const OWN_ROWS = 100;
const ENOUGH_POLLS = 10;
const REAP_EVERYTHING_MS = 1;

const FIELDS = { fields: { name: "string" }, indexes: {} } as const;
const DEFINITION: SchemaDefinition = { orders: FIELDS, audits: FIELDS };

let schema: Schema<Tables>;
let nextReqId = -900_000;

function Rows(prefix: string, count: number): Order[] {
  return Array.from({ length: count }, (_, n) => ({
    _id: `${prefix}-${n}`,
    name: `${prefix}-${n}`,
  }));
}

function Added(...ids: string[]) {
  return ids.map((_id) => ({
    changeType: "added",
    newValue: { _id, _instance: QUIET, name: _id },
  }));
}

function InsertOrder(client: PoolClient, instance: string, id: string) {
  const target = QualifiedName(SchemaName(SCHEMA_ID), TableName("orders"));
  return client.query(
    `INSERT INTO ${target} ("_instance", "_id", "name") VALUES ($1, $2, $2)`,
    [instance, id],
  );
}

async function BeginWithXid(): Promise<PoolClient> {
  const client = await AcquireClient();
  await client.query("BEGIN");
  await client.query("SELECT pg_current_xact_id()");
  return client;
}

class QuietFeed {
  readonly delivered: unknown[] = [];
  failure?: unknown;
  private readonly reqId = nextReqId--;
  private readonly polls: Poll[] = [];
  private finished = 0;
  private reading: Promise<void> = Promise.resolve();

  static async open(): Promise<QuietFeed> {
    const feed = new QuietFeed();
    feed.reading = feed.consume().catch((err: unknown) => {
      feed.failure = err;
    });
    await feed.until(() => feed.finished > 1);
    return feed;
  }

  async until(isReached: () => boolean): Promise<void> {
    const deadline = Date.now() + POLL_DEADLINE_MS;
    while (!isReached()) {
      if (Date.now() > deadline) {
        throw new Error(`gave up after ${this.delivered.length} events`);
      }
      await delay(TICK_MS);
    }
  }

  untilTimerPolled(): Promise<void> {
    const enough = this.polls.length + ENOUGH_POLLS;
    return this.until(
      () => this.failure !== undefined || this.finished >= enough,
    );
  }

  async rowsFilteredByLatestPoll(): Promise<number> {
    const { sql, params } = this.polls[this.polls.length - 1];
    const client = await BeginWithXid();
    try {
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = await client.query<ExplainRow>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
        params,
      );
      return RowsFiltered(plan.rows[0]["QUERY PLAN"][0].Plan);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  async close(): Promise<void> {
    await CloseOneFeed(this.reqId);
    await this.reading;
  }

  private async consume(): Promise<void> {
    const stages = schema.instance(QUIET).table("orders").changes().build();
    for (;;) {
      const events = await WithOptions(
        {
          changePollIntervalMs: POLL_INTERVAL_MS,
          changeBatchSize: BATCH_SIZE,
        },
        () => ReadFeedEvents(this.reqId, stages, this.recorded()),
      );
      if (events.length === 0) {
        return;
      }
      this.delivered.push(...events);
    }
  }

  private recorded(): FeedEnvironment {
    return {
      read: async (sql, params) => {
        this.polls.push({ sql, params });
        const result = await Query<PollRow>(sql, params);
        this.finished++;
        return result;
      },
      install: EnsureTriggers,
      origin: RegisteredOrigin,
      listen: EnsureListening,
    };
  }
}

function RowsFiltered(node: PlanNode): number {
  const own = (node["Rows Removed by Filter"] ?? 0) * node["Actual Loops"];
  return (node.Plans ?? []).map(RowsFiltered).reduce((sum, n) => sum + n, own);
}

describe("the change feed of a quiet instance", () => {
  let feed: QuietFeed;

  before(async () => {
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(QUIET).run();
    await schema.createInstance(BUSY).run();
  });

  beforeEach(async () => {
    await schema.instance(QUIET).table("orders").delete().run();
    await schema.instance(BUSY).table("orders").delete().run();
    await schema.instance(BUSY).table("audits").delete().run();
    feed = await QuietFeed.open();
  });

  afterEach(async () => {
    await feed.close();
  });

  after(async () => {
    await schema.destroyInstance(QUIET).run();
    await schema.destroyInstance(BUSY).run();
  });

  it("stops reading the rows another instance logged, and still delivers its own", async () => {
    await schema
      .instance(BUSY)
      .table("orders")
      .insert(Rows("busy", BUSY_ROWS))
      .run();
    await feed.untilTimerPolled();
    expect(await feed.rowsFilteredByLatestPoll()).to.equal(0);
    await schema.instance(QUIET).table("orders").insert(Rows("own", 2)).run();
    await feed.until(() => feed.delivered.length >= 2);
    await feed.untilTimerPolled();
    expect(feed.delivered).to.deep.equal(Added("own-0", "own-1"));
  });

  it("delivers every event of its own when they fill many batches", async () => {
    const rows = Rows("own", OWN_ROWS);
    await schema.instance(QUIET).table("orders").insert(rows).run();
    await feed.until(() => feed.delivered.length >= OWN_ROWS);
    await feed.untilTimerPolled();
    expect(feed.delivered).to.deep.equal(Added(...rows.map(({ _id }) => _id)));
  });

  it("delivers past another instance's open transaction and its unsettled rows", async () => {
    const own = await BeginWithXid();
    const open = await BeginWithXid();
    try {
      await InsertOrder(open, BUSY, "uncommitted");
      await schema.instance(BUSY).table("orders").insert(Rows("busy", 1)).run();
      await InsertOrder(own, QUIET, "own");
      await own.query("COMMIT");
      await feed.until(() => feed.delivered.length > 0);
      expect(feed.delivered).to.deep.equal(Added("own"));
    } finally {
      await open.query("ROLLBACK");
      own.release();
      open.release();
    }
  });

  it("never skips its own open transaction behind a later row of another instance", async () => {
    const other = await BeginWithXid();
    const own = await BeginWithXid();
    try {
      await InsertOrder(own, QUIET, "own");
      await InsertOrder(other, BUSY, "busy");
      await other.query("COMMIT");
      await feed.untilTimerPolled();
      expect(feed.delivered).to.deep.equal([]);
      await own.query("COMMIT");
      await feed.until(() => feed.delivered.length > 0);
      await feed.untilTimerPolled();
      expect(feed.delivered).to.deep.equal(Added("own"));
    } finally {
      await own.query("ROLLBACK");
      other.release();
      own.release();
    }
  });

  it("outlives the retention of rows only another table logged", async () => {
    await EnsureTriggers(SCHEMA_ID, "audits");
    await schema.instance(BUSY).table("audits").insert(Rows("audit", 1)).run();
    await feed.untilTimerPolled();
    const client = await AcquireClient();
    try {
      await delay(TICK_MS);
      expect(await ReapOnce(client, REAP_EVERYTHING_MS)).to.equal(true);
    } finally {
      client.release();
    }
    await feed.untilTimerPolled();
    expect(feed.failure).to.equal(undefined);
    await schema.instance(QUIET).table("orders").insert(Rows("own", 1)).run();
    await feed.until(() => feed.delivered.length > 0);
    expect(feed.delivered).to.deep.equal(Added("own-0"));
  });
});
