import { expect } from "chai";
import type { PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { AcquireClient } from "../connection";
import { WithOptions } from "./unit/spec-fixture";
import { ReapOnce } from "../implementations/database/reaper";
import { WaitForIndexes } from "../implementations/database/schema";
import { EnsureTriggers } from "../implementations/database/migrate";
import {
  CloseOneFeed,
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
}

const SCHEMA_ID = "feed_writers";
const SHOP = "shop";
const BATCH_SIZE = 2;
const POLL_INTERVAL_MS = 10;
const SEVERAL_POLLS_MS = 150;
const DEADLINE_MS = 5000;
const TICK_MS = 5;
const REAP_EVERYTHING_MS = 1;

const DEFINITION: SchemaDefinition = {
  orders: { fields: { name: "string" }, indexes: {} },
};

let schema: Schema<Tables>;
let nextReqId = -800_000;

function Orders(): string {
  return QualifiedName(SchemaName(SCHEMA_ID), TableName("orders"));
}

function Added(id: string, name = id) {
  return {
    changeType: "added",
    newValue: { _id: id, _instance: SHOP, name },
  };
}

function Names(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, n) => `${prefix}-${n}`);
}

const openWriters = new Set<Writer>();

class Writer {
  private constructor(private readonly client: PoolClient) {}

  static async begin(): Promise<Writer> {
    const writer = new Writer(await AcquireClient());
    openWriters.add(writer);
    await writer.client.query("BEGIN");
    await writer.client.query("SELECT pg_current_xact_id()");
    return writer;
  }

  async insert(...ids: string[]): Promise<void> {
    await this.client.query(
      `INSERT INTO ${Orders()} ("_instance", "_id", "name") SELECT $1, "id", "id" FROM unnest($2::text[]) "id"`,
      [SHOP, ids],
    );
  }

  async rename(id: string, name: string): Promise<void> {
    await this.client.query(
      `UPDATE ${Orders()} SET "name" = $3 WHERE "_instance" = $1 AND "_id" = $2`,
      [SHOP, id, name],
    );
  }

  async end(outcome: "COMMIT" | "ROLLBACK"): Promise<void> {
    openWriters.delete(this);
    await this.client.query(outcome);
    this.client.release();
  }
}

function ReadShop(reqId: number): Promise<unknown[]> {
  const stages = schema.instance(SHOP).table("orders").changes().build();
  return WithOptions(
    { changePollIntervalMs: POLL_INTERVAL_MS, changeBatchSize: BATCH_SIZE },
    () => ReadFeedEvents(reqId, stages),
  );
}

class ShopFeed {
  readonly delivered: unknown[] = [];
  failure?: unknown;
  private readonly reqId = nextReqId--;
  private readonly reading: Promise<void>;

  private constructor() {
    this.reading = this.consume().catch((err: unknown) => {
      this.failure = err;
    });
  }

  static async open(): Promise<ShopFeed> {
    const feed = new ShopFeed();
    await delay(SEVERAL_POLLS_MS);
    return feed;
  }

  async receives(count: number): Promise<unknown[]> {
    const deadline = Date.now() + DEADLINE_MS;
    while (this.delivered.length < count && Date.now() < deadline) {
      await delay(TICK_MS);
    }
    await delay(SEVERAL_POLLS_MS);
    return this.delivered;
  }

  async close(): Promise<void> {
    await CloseOneFeed(this.reqId);
    await this.reading;
  }

  private async consume(): Promise<void> {
    for (;;) {
      const events = await ReadShop(this.reqId);
      if (events.length === 0) {
        return;
      }
      this.delivered.push(...events);
    }
  }
}

function InsertBefore() {
  const orders = schema.instance(SHOP).table("orders");
  return orders.insert({ _id: "before", name: "before" }).run();
}

async function Reap(): Promise<void> {
  const client = await AcquireClient();
  try {
    await delay(TICK_MS);
    expect(await ReapOnce(client, REAP_EVERYTHING_MS)).to.equal(true);
  } finally {
    client.release();
  }
}

describe("a change feed of an instance with concurrent writers", () => {
  let feed: ShopFeed | undefined;

  before(async () => {
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(SHOP).run();
    await EnsureTriggers(SCHEMA_ID, "orders");
  });

  beforeEach(async () => {
    await schema.instance(SHOP).table("orders").delete().run();
  });

  afterEach(async () => {
    for (const writer of openWriters) {
      await writer.end("ROLLBACK");
    }
    await feed?.close();
    feed = undefined;
  });

  after(async () => {
    await schema.destroyInstance(SHOP).run();
  });

  it("delivers a lower seq that commits after a higher one", async () => {
    feed = await ShopFeed.open();
    const older = await Writer.begin();
    const newer = await Writer.begin();
    await newer.insert("low-seq");
    await older.insert("high-seq");
    await older.end("COMMIT");
    const first = [...(await feed.receives(1))];
    await newer.end("COMMIT");
    const both = await feed.receives(2);
    expect(first).to.deep.equal([Added("high-seq")]);
    expect(both).to.deep.equal([Added("high-seq"), Added("low-seq")]);
  });

  it("delivers a lower seq that commits after the feed opened above it", async () => {
    const older = await Writer.begin();
    const newer = await Writer.begin();
    await newer.insert("low-seq");
    await older.insert("high-seq");
    await older.end("COMMIT");
    feed = await ShopFeed.open();
    await newer.end("COMMIT");
    expect(await feed.receives(1)).to.deep.equal([Added("low-seq")]);
  });

  it("delivers each event once when late ones fill several batches", async () => {
    const reqId = nextReqId--;
    const first = ReadShop(reqId);
    await delay(SEVERAL_POLLS_MS);
    const older = await Writer.begin();
    const newer = await Writer.begin();
    const low = Names("low", 5);
    const high = Names("high", 5);
    await newer.insert(...low);
    await older.insert(...high);
    await older.end("COMMIT");
    const delivered = [...(await first)];
    await newer.end("COMMIT");
    while (delivered.length < low.length + high.length) {
      delivered.push(...(await ReadShop(reqId)));
    }
    await CloseOneFeed(reqId);
    expect(delivered).to.deep.equal(
      [...high.slice(0, BATCH_SIZE), ...low, ...high.slice(BATCH_SIZE)].map(
        (id) => Added(id),
      ),
    );
  });

  it("keeps the order of one row while another writer stays open", async () => {
    feed = await ShopFeed.open();
    const older = await Writer.begin();
    const open = await Writer.begin();
    const newer = await Writer.begin();
    await newer.insert("order");
    await newer.end("COMMIT");
    await older.rename("order", "renamed");
    await older.end("COMMIT");
    const received = [...(await feed.receives(2))];
    await open.end("ROLLBACK");
    expect(received).to.deep.equal([
      Added("order"),
      {
        changeType: "modified",
        oldValue: { _id: "order", _instance: SHOP, name: "order" },
        newValue: { _id: "order", _instance: SHOP, name: "renamed" },
      },
    ]);
  });

  it("outlives the retention of rows logged before it opened", async () => {
    await InsertBefore();
    const open = await Writer.begin();
    await open.insert("late");
    feed = await ShopFeed.open();
    await Reap();
    await feed.receives(0);
    await open.end("COMMIT");
    expect(await feed.receives(1)).to.deep.equal([Added("late")]);
    expect(feed.failure).to.equal(undefined);
  });

  it("ends when a late event was reaped before it read it", async () => {
    const reqId = nextReqId--;
    const late = await Writer.begin();
    const prompt = await Writer.begin();
    await late.insert("late");
    await prompt.insert("prompt");
    await InsertBefore();
    const first = ReadShop(reqId);
    await delay(SEVERAL_POLLS_MS);
    await prompt.end("COMMIT");
    expect(await first).to.deep.equal([Added("prompt")]);
    await late.end("COMMIT");
    await Reap();
    const failure: unknown = await ReadShop(reqId).catch((err: unknown) => err);
    expect(String(failure)).to.contain("were reaped before it read them");
  });
});
