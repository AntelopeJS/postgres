import { expect } from "chai";
import { inspect } from "node:util";
import type { Changes } from "@antelopejs/interface-database/common";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { Query } from "../connection";
import { WithOptions } from "./unit/spec-fixture";
import { LOG } from "../implementations/database/changes";
import { WaitForIndexes } from "../implementations/database/schema";
import { EnsureTriggers } from "../implementations/database/migrate";
import { EnsureListening } from "../implementations/database/listener";
import { RegisteredOrigin } from "../implementations/database/selection";
import type { RowObject } from "../implementations/database/result";
import { SchemaName, TableName } from "../implementations/database/identifier";
import {
  CloseOneFeed,
  type FeedReader,
  ReadFeedEvents,
} from "../implementations/database/feeds";

interface Order {
  _id: string;
  k: string;
  name: string;
  amount: number;
  paid: boolean;
  made: Date;
  parts: { at: Date };
  tags: string[];
}

interface Tables {
  orders: Order;
}

type PollRow = Awaited<ReturnType<FeedReader>>["rows"][number];

const SCHEMA_ID = "feed_rows";
const SHOP = "shop";
const POLL_INTERVAL_MS = 10;
const WHOLE_LOG = 256;

const DEFINITION: SchemaDefinition = {
  orders: {
    fields: {
      k: "string",
      name: "string",
      amount: "number",
      paid: "boolean",
      made: "date",
      parts: { at: "date" },
      tags: "string[]",
    },
    indexes: {},
  },
};

/** Logged rows as jsonb text, each one a row that some reading of it could answer differently. */
const HARD_ROWS = {
  "every member": `{"name": "a", "amount": 1.5, "paid": false, "made": "2024-01-02T03:04:05.678901+00:00", "parts": {"at": "2024-01-02T00:00:00Z", "other": null}, "tags": ["x"], "_extra": {"zz": 1, "aa": {"b": null}}}`,
  "nulls and absent members": `{"name": null, "amount": null, "parts": null, "tags": null, "_extra": null}`,
  "members of another type than declared": `{"name": 7, "amount": "7", "paid": "true", "made": 1712345678000, "parts": "text", "tags": {"a": 1}}`,
  "numbers a column spells as text": `{"amount": "NaN"}`,
  "a number beyond the exact integers": `{"amount": 9007199254740993, "_extra": {"n": 9007199254740993}}`,
  "declared names kept in the overflow": `{"name": "column", "amount": 1, "_extra": {"name": "kept", "amount": "kept", "made": "2024-01-02T00:00:00Z", "_instance": "kept"}}`,
  "overflow names that look like indices": `{"k": "a", "_extra": {"10": 1, "Z": 2, "b": 3, "2": 4, "é": 5}}`,
  "a column no field declares": `{"name": "a", "dropped": 1}`,
  "a day its month does not have": `{"made": "2024-02-30T00:00:00+00:00"}`,
  "an offset": `{"made": "2024-01-01T00:00:00+05:30"}`,
  "an hour past the day": `{"made": "2024-01-01T24:00:00+00:00"}`,
  "a date with no time": `{"made": "2024-01-01"}`,
  "a date before our era": `{"made": "0044-03-15T00:00:00+00:00 BC"}`,
  "an instant with no end": `{"made": "infinity"}`,
  "text that is no date": `{"made": "hello"}`,
  "an overflow that is a list": `{"name": "a", "_extra": [1, 2]}`,
  "an overflow that names a prototype": `{"name": "a", "_extra": {"__proto__": {"a": 1}}}`,
};

const PLAIN_ROW = `{"name": "plain", "amount": 1, "_extra": {"zz": 1}}`;

let schema: Schema<Tables>;
let nextReqId = -600_000;

function Orders() {
  return schema.instance(SHOP).table("orders");
}

/** Logs the rows as events of one statement, each an update from the row before it to itself. */
async function Log(rows: readonly string[]): Promise<void> {
  await Query(
    `INSERT INTO ${LOG} ("schema_id", "table_id", "instance", "op", "old_row", "new_row")
     SELECT $1, $2, $3, 'modified', "id" || lag("r", 1, "r") OVER (ORDER BY "n"), "id" || "r"
       FROM unnest($4::jsonb[]) WITH ORDINALITY AS "rows"("r", "n"),
            LATERAL jsonb_build_object('_id', "n"::text, '_instance', $3::text) AS "id"
      ORDER BY "n"`,
    [SchemaName(SCHEMA_ID), TableName("orders"), SHOP, rows],
  );
}

class Feed {
  /** What each statement that scanned an event answered. */
  readonly answers: PollRow[] = [];
  private finished = 0;
  private readonly reqId = nextReqId--;

  constructor(
    private readonly changes: ReturnType<ReturnType<typeof Orders>["changes"]>,
    private readonly batchSize: number,
  ) {}

  private read(): Promise<unknown[]> {
    return WithOptions(
      {
        changePollIntervalMs: POLL_INTERVAL_MS,
        changeBatchSize: this.batchSize,
      },
      () =>
        ReadFeedEvents(this.reqId, this.changes.build(), {
          read: async (sql, params) => {
            const result = await Query<PollRow>(sql, params);
            const scanned = result.rows.filter((row) => row.scanned_count > 0);
            this.answers.push(...scanned);
            this.finished++;
            return result;
          },
          install: EnsureTriggers,
          origin: RegisteredOrigin,
          listen: EnsureListening,
        }),
    );
  }

  /** Opens the feed, logs the rows behind it, and answers the events of all of them. */
  async deliver(rows: readonly string[]): Promise<unknown[]> {
    const first = this.read();
    while (this.finished < 2) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Log(rows);
    const delivered = [...(await first)];
    while (delivered.length < rows.length) {
      delivered.push(...(await this.read()));
    }
    await CloseOneFeed(this.reqId);
    return delivered;
  }
}

/** Key order, a `Date` against its text and an absent key against `null` all show in the print. */
function Printed(events: unknown[]): string[] {
  return events.map((event) => inspect(event, { depth: null }));
}

function Modified(
  oldValue: RowObject,
  newValue: RowObject,
): Changes<RowObject> {
  return { changeType: "modified", oldValue, newValue };
}

describe("the rows a change feed reads", () => {
  before(async () => {
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(SHOP).run();
    await EnsureTriggers(SCHEMA_ID, "orders");
  });

  after(async () => {
    await schema.destroyInstance(SHOP).run();
  });

  it("come as they were logged, with no document built of them", async () => {
    const plain = new Feed(Orders().changes(), WHOLE_LOG);
    const filtered = new Feed(
      Orders()
        .filter((order) => order.key("amount").eq(1))
        .changes(),
      WHOLE_LOG,
    );
    for (const feed of [plain, filtered]) {
      await feed.deliver([PLAIN_ROW, PLAIN_ROW]);
      expect(feed.answers).to.have.lengthOf(1);
      const [{ events }] = feed.answers;
      expect(events[0].old).to.have.property("_extra");
      expect(events[0].new).to.have.property("_extra");
    }
  });

  for (const [name, row] of Object.entries(HARD_ROWS)) {
    it(`deliver the document PostgreSQL builds: ${name}`, async () => {
      const rows = [PLAIN_ROW, row, PLAIN_ROW];
      const built = new Feed(
        Orders()
          .map((order) => order)
          .changes(),
        WHOLE_LOG,
      );
      const read = new Feed(Orders().changes(), WHOLE_LOG);
      const expected = Printed(await built.deliver(rows));
      expect(Printed(await read.deliver(rows))).to.deep.equal(expected);
    });
  }

  it("lose and repeat no event around one that PostgreSQL has to read", async () => {
    const rolled = HARD_ROWS["a day its month does not have"];
    const rows = [PLAIN_ROW, PLAIN_ROW, PLAIN_ROW, rolled, PLAIN_ROW];
    const feed = new Feed(Orders().changes(), 2);
    const Plain = (id: string) => ({
      _id: id,
      _instance: SHOP,
      name: "plain",
      amount: 1,
      zz: 1,
    });
    const Undated = (id: string) => ({ _id: id, _instance: SHOP });
    expect(await feed.deliver(rows)).to.deep.equal([
      Modified(Plain("1"), Plain("1")),
      Modified(Plain("2"), Plain("2")),
      Modified(Plain("3"), Plain("3")),
      Modified(Plain("4"), Undated("4")),
      Modified(Undated("5"), Plain("5")),
    ]);
  });
});
