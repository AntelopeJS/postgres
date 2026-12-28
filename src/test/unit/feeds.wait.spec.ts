import { expect } from "chai";

import { WithOptions } from "./spec-fixture";
import { CloseOneFeed } from "../../implementations/database/feeds";
import type { LoggedEvent } from "../../implementations/database/feed-poll";
import { Feed, Reader, Step } from "./feeds-fixture";

const SETTLE_MS = 60;
const SLOW_CONSUMER_MS = 5 * SETTLE_MS;
const LONG_POLL_MS = 60_000;

function Added(_id: string): LoggedEvent {
  return { op: "added", old: null, new: { _id, _extra: {} } };
}

describe("a change feed after a batch that was not full", () => {
  it("waits rather than reading the log again at once", async () => {
    const { read, asked } = Reader([
      { scanned_to: "0" },
      { scanned_to: "1", events: [Added("lone")] },
      { events: [] },
    ]);
    const options = { changePollIntervalMs: LONG_POLL_MS };
    await Feed(async (reqId) => {
      await WithOptions(options, () => Step(reqId, read));
      const pending = WithOptions(options, () => Step(reqId, read));
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      expect(asked).to.have.lengthOf(2);
      await CloseOneFeed(reqId);
      expect(await pending).to.deep.equal([]);
    });
  });

  it("counts that wait from the last poll, not from a read that came later", async () => {
    const { read } = Reader([
      { scanned_to: "0" },
      { scanned_to: "1", events: [Added("first")] },
      { scanned_to: "2", events: [Added("second")] },
    ]);
    const options = { changePollIntervalMs: SLOW_CONSUMER_MS };
    await Feed(async (reqId) => {
      await WithOptions(options, () => Step(reqId, read));
      await new Promise((resolve) => setTimeout(resolve, SLOW_CONSUMER_MS));
      const events = await Promise.race([
        WithOptions(options, () => Step(reqId, read)),
        new Promise((resolve) => setTimeout(resolve, SETTLE_MS, "waiting")),
      ]);
      expect(events).to.have.nested.property("[0].newValue._id", "second");
    });
  });
});
