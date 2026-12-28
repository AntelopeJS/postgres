import { expect } from "chai";

import { GetOptions } from "../config";
import { AcquireClient, Connect, Disconnect, Query } from "../connection";
import { StartReaper } from "../implementations/database/reaper";

const POOL_MAX = 2;
const DEADLINE_MS = 2_000;
const STALLED = "stalled";
const ANSWERED = "answered";

function Outcome(request: Promise<unknown>): Promise<string> {
  const deadline = new Promise<string>((resolve) => {
    setTimeout(() => resolve(STALLED), DEADLINE_MS).unref();
  });
  const settled = request.then(() => ANSWERED, String);
  return Promise.race([settled, deadline]);
}

describe("a pool that ends while requests wait for a connection", () => {
  it("refuses the queued request, where pg-pool alone never answers it, and still answers the one whose connection is opening", async () => {
    const options = GetOptions();
    await Connect({ ...options, pool: { ...options.pool, max: POOL_MAX } });
    try {
      const held = await AcquireClient();
      const opening = Outcome(Query("SELECT 1"));
      const queued = Outcome(Query("SELECT 1"));
      const ended = Outcome(Disconnect());

      expect(await queued).to.equal(
        "Error: the PostgreSQL pool ended before it had a connection to give, so nothing ran",
      );
      expect(await opening).to.equal(ANSWERED);
      held.release();
      expect(await ended).to.equal(ANSWERED);
    } finally {
      await Connect(options);
      StartReaper();
    }
  });
});
