import { expect } from "chai";
import { setTimeout as delay } from "node:timers/promises";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { WithOptions } from "./unit/spec-fixture";
import { Query } from "../connection";
import { WaitUntil } from "./indexes-fixture";
import { WaitForIndexes } from "../implementations/database/schema";
import { EnsureTriggers } from "../implementations/database/migrate";
import { EnsureListening } from "../implementations/database/listener";
import { RegisteredOrigin } from "../implementations/database/selection";
import {
  CloseOneFeed,
  type FeedEnvironment,
  ReadFeedEvents,
} from "../implementations/database/feeds";

interface Order {
  _id: string;
  name: string;
}

interface Tables {
  orders: Order;
}

const SCHEMA_ID = "feed_wake";
const SHOP = "shop";
const LONG_POLL_MS = 60_000;
const NOTIFIED_MS = 150;
const DEADLINE_MS = 5000;
const REQ_ID = -700_000;

const DEFINITION: SchemaDefinition = {
  orders: { fields: { name: "string" }, indexes: {} },
};

function Added(id: string) {
  return {
    changeType: "added",
    newValue: { _id: id, _instance: SHOP, name: id },
  };
}

describe("a change feed notified between two reads", () => {
  let schema: Schema<Tables>;

  before(async () => {
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(SHOP).run();
  });

  after(async () => {
    await CloseOneFeed(REQ_ID);
    await schema.destroyInstance(SHOP).run();
  });

  it("reads at once for a notification that arrived before the read", async () => {
    const orders = schema.instance(SHOP).table("orders");
    const stages = orders.changes().build();
    let isOpen = false;
    const env: FeedEnvironment = {
      read: Query,
      install: EnsureTriggers,
      origin: RegisteredOrigin,
      listen: async () => {
        await EnsureListening();
        isOpen = true;
      },
    };
    const read = () =>
      WithOptions({ changePollIntervalMs: LONG_POLL_MS }, () =>
        ReadFeedEvents(REQ_ID, stages, env),
      );
    const first = read();
    await WaitUntil(() => Promise.resolve(isOpen));
    await orders.insert({ _id: "first", name: "first" }).run();
    expect(await first).to.deep.equal([Added("first")]);
    await orders.insert({ _id: "second", name: "second" }).run();
    await delay(NOTIFIED_MS);
    const second = await Promise.race([read(), delay(DEADLINE_MS, "waiting")]);
    expect(second).to.deep.equal([Added("second")]);
  });
});
