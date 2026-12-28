import { expect } from "chai";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { GetOptions } from "../config";
import { WaitUntil } from "./indexes-fixture";
import { LOG } from "../implementations/database/changes";
import { StartReaper } from "../implementations/database/reaper";
import { WaitForIndexes } from "../implementations/database/schema";
import { EnsureTriggers } from "../implementations/database/migrate";
import { Connect, Disconnect, GetPool, Query } from "../connection";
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

const DATABASE = "antelopejs_reaper_rest";
const SCHEMA_ID = "reaper_rest";
const SHOP = "shop";
const TICKS_IN_AN_HOUR = 24;

const DEFINITION: SchemaDefinition = {
  orders: { fields: { name: "string" }, indexes: {} },
};

const OPERATIONS = ["insert", "update", "delete"];

function Orders(): string {
  return QualifiedName(SchemaName(SCHEMA_ID), TableName("orders"));
}

function IsPoolIdle(): boolean {
  const pool = GetPool();
  return pool.waitingCount === 0 && pool.idleCount === pool.totalCount;
}

/**
 * Starts the reaper and hands back its tick, which a spec fires instead of waiting for the timer.
 * The real timer stays armed, but the default retention puts its first tick minutes away.
 */
function StartWithTick(): () => void {
  const realSet = globalThis.setInterval;
  let tick: () => void = () => expect.fail("the reaper armed no timer");
  globalThis.setInterval = <TArgs extends unknown[]>(
    handler: (...args: TArgs) => void,
    ms?: number,
    ...rest: TArgs
  ): NodeJS.Timeout => {
    tick = () => handler(...rest);
    return realSet(handler, ms, ...rest);
  };
  try {
    StartReaper();
  } finally {
    globalThis.setInterval = realSet;
  }
  return tick;
}

/** Fires one tick and answers whether it borrowed a connection, which every pass does at once. */
async function Passes(tick: () => void): Promise<boolean> {
  await WaitUntil(() => Promise.resolve(IsPoolIdle()));
  tick();
  const passed = !IsPoolIdle();
  await WaitUntil(() => Promise.resolve(IsPoolIdle()));
  return passed;
}

async function Logged(): Promise<number> {
  const { rows } = await Query<{ n: number }>(
    `SELECT count(*)::int AS "n" FROM ${LOG}`,
  );
  return rows[0].n;
}

describe("the change log's reaper on a database where no table is watched", () => {
  const options = GetOptions();
  let schema: Schema<Tables>;

  before(async () => {
    const url = new URL(options.url);
    url.pathname = `/${DATABASE}`;
    await Query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await Query(`CREATE DATABASE ${DATABASE}`);
    await Disconnect();
    await Connect({ ...options, url: url.toString() });
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(SHOP).run();
  });

  after(async () => {
    await Disconnect();
    await Connect(options);
    StartReaper();
    await Query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  });

  it("passes once, then leaves the database alone for an hour of ticks", async () => {
    const tick = StartWithTick();
    expect(await Passes(tick)).to.equal(true);
    const ticks: boolean[] = [];
    for (let n = 0; n < TICKS_IN_AN_HOUR; n++) {
      ticks.push(await Passes(tick));
    }
    expect(ticks.indexOf(true)).to.equal(TICKS_IN_AN_HOUR - 1);
  });

  it("passes again as soon as this process installs triggers, which a rest left to run out would not", async () => {
    const tick = StartWithTick();
    expect(await Passes(tick)).to.equal(true);
    expect(await Passes(tick)).to.equal(false);
    await EnsureTriggers(SCHEMA_ID, "orders");
    expect(await Passes(tick)).to.equal(true);
    expect(await Passes(tick)).to.equal(true);
  });

  it("keeps passing over rows left after the triggers were dropped, and rests once they are deleted", async () => {
    await EnsureTriggers(SCHEMA_ID, "orders");
    await schema
      .instance(SHOP)
      .table("orders")
      .insert({ _id: "a", name: "a" })
      .run();
    for (const operation of OPERATIONS) {
      await Query(
        `DROP TRIGGER antelopejs_changes_${operation} ON ${Orders()}`,
      );
    }
    const tick = StartWithTick();
    expect(await Passes(tick)).to.equal(true);
    expect(await Passes(tick)).to.equal(true);
    expect(await Logged()).to.equal(1);
    await Query(`UPDATE ${LOG} SET "created_at" = now() - interval '1 day'`);
    expect(await Passes(tick)).to.equal(true);
    expect(await Logged()).to.equal(0);
    expect(await Passes(tick)).to.equal(false);
  });
});
