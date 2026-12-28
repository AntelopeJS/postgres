import { expect } from "chai";
import { SettleBeforeDisconnect } from "../../connection";
import {
  CloseAllCursors,
  CloseOneCursor,
  CountOpenCursors,
} from "../../implementations/database/cursors";
import {
  baseline,
  BEGIN,
  CapturingTimers,
  CLOSE_AND_ROLLBACK,
  Count,
  DECLARE,
  DECLARE_POSITION,
  Delay,
  DESTROY,
  FETCH,
  GuardTheRegistry,
  LAST_TIMER,
  NEVER_ARRIVED,
  NEXT_TURN_MS,
  NextReqId,
  NOT_OBSERVED,
  PARAM_MARKER,
  PARAMS,
  PROBING,
  Read,
  REAP_WINDOW_MS,
  REAPER_PROBE_MS,
  REAPING,
  Recorder,
  Rejection,
  RELEASE,
  Requesting,
  ROLLBACK,
  Rows,
  Settle,
  STALE_TIMER,
  STUB_FAILURE,
  TimerRecorder,
  WhenHeld,
} from "./cursors-fixture";

describe("the cursor registry", () => {
  GuardTheRegistry();

  it("rolls back and releases when the DECLARE is refused, registering nothing", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [], DECLARE);
    const err = await Rejection(Read(reqId, open));
    expect(err.message).to.equal(STUB_FAILURE);
    expect(log.statements).to.deep.equal([
      BEGIN,
      DECLARE,
      FETCH,
      ROLLBACK,
      RELEASE,
    ]);
    expect(log.pipelined).to.deep.equal([true, true, true, false, false]);
    expect(log.releases).to.equal(1);
    expect(CountOpenCursors()).to.equal(baseline);
    expect(await Read(reqId, open)).to.deep.equal([]);
    expect(log.acquires).to.equal(1);
  });

  it("acquires nothing when the statement never compiled", async () => {
    const log = Recorder();
    const refused = new Error("this stage array compiles no relation");
    const err = await Rejection(
      Read(NextReqId(), () => Promise.reject(refused)),
    );
    expect(err).to.equal(refused);
    expect(log.statements).to.deep.equal([]);
    expect(log.acquires).to.equal(0);
    expect(CountOpenCursors()).to.equal(baseline);
  });

  it("rolls back and releases when a FETCH is refused", async () => {
    const log = Recorder();
    const open = Requesting(log, [Rows(1, 2, 3)], FETCH);
    await Rejection(Read(NextReqId(), open));
    expect(log.statements).to.deep.equal([
      BEGIN,
      DECLARE,
      FETCH,
      ROLLBACK,
      RELEASE,
    ]);
    expect(log.releases).to.equal(1);
    expect(CountOpenCursors()).to.equal(baseline);
  });

  it("destroys a client whose rollback failed, where a plain release lends out a session still in the transaction", async () => {
    const log = Recorder();
    const open = Requesting(log, [Rows(1)], CLOSE_AND_ROLLBACK);
    const reqId = NextReqId();
    expect(await Read(reqId, open)).to.deep.equal([1]);
    expect(await Read(reqId, open)).to.deep.equal([]);
    expect(log.statements).to.deep.equal([
      BEGIN,
      DECLARE,
      FETCH,
      CLOSE_AND_ROLLBACK,
      DESTROY,
    ]);
    expect(CountOpenCursors()).to.equal(baseline);
  });

  it("answers two concurrent reads consecutive batches, over one open", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1, 2, 3), Rows(4, 5, 6)]);
    const answers = await Promise.all([Read(reqId, open), Read(reqId, open)]);
    expect(answers).to.deep.equal([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(log.statements).to.deep.equal([BEGIN, DECLARE, FETCH, FETCH]);
    expect(log.acquires).to.equal(1);
    await CloseOneCursor(reqId);
    expect(log.releases).to.equal(1);
  });

  it("arms an unreferenced reaper on every read", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [
      Rows(1, 2, 3),
      Rows(4, 5, 6),
      Rows(7, 8, 9),
      Rows(10),
    ]);
    const timers = TimerRecorder();
    await CapturingTimers(timers, REAPER_PROBE_MS, async () => {
      await Read(reqId, open, PROBING);
      await Read(reqId, open, PROBING);
      await Read(reqId, open, PROBING);
    });
    expect(timers.armed).to.have.length(3);
    expect(timers.armed.map((timer) => timer.hasRef())).to.deep.equal([
      false,
      false,
      false,
    ]);
    await CloseOneCursor(reqId);
  });

  it("clears the reaper it armed on the previous read, and the last one on close", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [
      Rows(1, 2, 3),
      Rows(4, 5, 6),
      Rows(7, 8, 9),
      Rows(10),
    ]);
    const timers = TimerRecorder();
    await CapturingTimers(timers, REAPER_PROBE_MS, async () => {
      await Read(reqId, open, PROBING);
      await Read(reqId, open, PROBING);
      await Read(reqId, open, PROBING);
      expect(timers.cleared).to.deep.equal([timers.armed[0], timers.armed[1]]);
      await CloseOneCursor(reqId);
    });
    expect(timers.cleared).to.deep.equal(timers.armed);
  });
});

describe("the cursor registry", () => {
  GuardTheRegistry();

  it("ignores a reaper timer that fired before a read re-armed it", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1, 2, 3), Rows(4, 5, 6)]);
    const timers = TimerRecorder();
    await CapturingTimers(timers, REAPER_PROBE_MS, async () => {
      await Read(reqId, open, PROBING);
      await Read(reqId, open, PROBING);
    });
    timers.handlers[STALE_TIMER]();
    await Delay(REAP_WINDOW_MS);
    expect(log.statements).to.deep.equal([BEGIN, DECLARE, FETCH, FETCH]);
    expect(log.releases).to.equal(0);
    expect(CountOpenCursors()).to.equal(baseline + 1);
    await CloseOneCursor(reqId);
  });

  it("keeps a reaper that fires mid-read from cutting into the read", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1, 2, 3), Rows(4, 5, 6)]);
    const timers = TimerRecorder();
    await CapturingTimers(timers, REAPER_PROBE_MS, async () => {
      await Read(reqId, open, PROBING);
      log.holdsNextFetch = true;
      const held = Read(reqId, open, PROBING);
      while (!log.resumeFetch) {
        await Delay(NEXT_TURN_MS);
      }
      timers.handlers[timers.handlers.length - LAST_TIMER]();
      log.resumeFetch();
      expect(await held).to.deep.equal([4, 5, 6]);
    });
    expect(log.statements).to.deep.equal([BEGIN, DECLARE, FETCH, FETCH]);
    expect(log.releases).to.equal(0);
    await CloseOneCursor(reqId);
  });

  it("reclaims a cursor left idle past its timeout, through the same teardown", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1, 2, 3), Rows(4)]);
    expect(await Read(reqId, open, REAPING)).to.deep.equal([1, 2, 3]);
    await Delay(REAP_WINDOW_MS);
    expect(log.statements).to.deep.equal([
      BEGIN,
      DECLARE,
      FETCH,
      CLOSE_AND_ROLLBACK,
      RELEASE,
    ]);
    expect(log.releases).to.equal(1);
    expect(CountOpenCursors()).to.equal(baseline);
  });

  it("fetches a literal count and binds no parameter to it", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1, 2, 3)]);
    await Read(reqId, open);
    await CloseOneCursor(reqId);
    const fetched = log.statements.indexOf(FETCH);
    expect(log.statements[fetched]).to.equal(
      `FETCH FORWARD 3 FROM "antelopejs_cursor"`,
    );
    expect(log.statements[fetched]).to.not.match(PARAM_MARKER);
    expect(log.bound[fetched]).to.deep.equal([]);
  });

  it("binds the rendered statement's parameters on the DECLARE", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1)]);
    await Read(reqId, open);
    await CloseOneCursor(reqId);
    expect(log.statements[DECLARE_POSITION]).to.equal(DECLARE);
    expect(log.statements[DECLARE_POSITION]).to.match(PARAM_MARKER);
    expect(log.bound[DECLARE_POSITION]).to.deep.equal(PARAMS);
  });
});

describe("the cursor registry", () => {
  GuardTheRegistry();

  it("closes every open cursor, and empties the registry, where counting only this file's cursors misses a client that blocks pool.end()", async () => {
    const first = Recorder();
    const second = Recorder();
    await Read(NextReqId(), Requesting(first, [Rows(1, 2, 3)]));
    await Read(NextReqId(), Requesting(second, [Rows(4, 5, 6)]));
    expect(CountOpenCursors()).to.equal(baseline + 2);
    await CloseAllCursors();
    expect(CountOpenCursors()).to.equal(0);
    expect([first.releases, second.releases]).to.deep.equal([1, 1]);
    expect([
      Count(first, CLOSE_AND_ROLLBACK),
      Count(second, CLOSE_AND_ROLLBACK),
    ]).to.deep.equal([1, 1]);
  });

  it("opens nothing for a read that arrives while the sweep is running", async () => {
    const held = Recorder();
    const arriving = Recorder();
    const heldId = NextReqId();
    const arrivingId = NextReqId();
    const openArriving = Requesting(arriving, [Rows(7, 8, 9)]);
    let late: Promise<unknown[]> | undefined;
    let isAnswered = false;
    held.whenReleased = () => {
      late =
        late ??
        Read(arrivingId, openArriving).then((answer) => {
          isAnswered = true;
          return answer;
        });
    };
    const openHeld = Requesting(held, [Rows(1, 2, 3), Rows(4, 5, 6)]);
    expect(await Read(heldId, openHeld)).to.deep.equal([1, 2, 3]);
    await SettleBeforeDisconnect(() => Promise.resolve());
    if (!late) {
      throw new Error(NEVER_ARRIVED);
    }
    expect(isAnswered).to.equal(true);
    expect(await late).to.deep.equal([]);
    expect(arriving.acquires).to.equal(0);
    expect(arriving.statements).to.deep.equal([]);
    expect(held.acquires).to.equal(1);
    expect(held.releases).to.equal(1);
  });

  it("opens nothing for a read that arrives while the pool is ending, where a client taken then keeps it from ending", async () => {
    const log = Recorder();
    let late: unknown[] | undefined;
    await SettleBeforeDisconnect(async () => {
      late = await Read(NextReqId(), Requesting(log, [Rows(1, 2, 3)]));
    });
    expect(late).to.deep.equal([]);
    expect(log.acquires).to.equal(0);
  });

  it("counts a cursor whose teardown is still on the wire as checked out", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1)]);
    log.holdsStatement = CLOSE_AND_ROLLBACK;
    expect(await Read(reqId, open)).to.deep.equal([1]);
    const ending = Read(reqId, open);
    const resume = await WhenHeld(log);
    expect(CountOpenCursors()).to.equal(baseline + 1);
    expect(log.releases).to.equal(0);
    resume();
    expect(await ending).to.deep.equal([]);
    expect(log.releases).to.equal(1);
    expect(CountOpenCursors()).to.equal(baseline);
  });

  it("does not resolve the sweep while a self-reclaim is still on the wire", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1)]);
    log.holdsStatement = CLOSE_AND_ROLLBACK;
    expect(await Read(reqId, open)).to.deep.equal([1]);
    const ending = Read(reqId, open);
    const resume = await WhenHeld(log);
    let isSwept = false;
    const sweeping = CloseAllCursors().then(() => {
      isSwept = true;
    });
    await Settle();
    expect(isSwept).to.equal(false);
    expect(log.releases).to.equal(0);
    resume();
    await sweeping;
    expect(log.releases).to.equal(1);
    expect(await ending).to.deep.equal([]);
  });

  it("does not resolve the sweep while an explicit close is still on the wire", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1, 2, 3), Rows(4)]);
    expect(await Read(reqId, open)).to.deep.equal([1, 2, 3]);
    log.holdsStatement = CLOSE_AND_ROLLBACK;
    const closing = CloseOneCursor(reqId);
    const resume = await WhenHeld(log);
    let isSwept = false;
    const sweeping = CloseAllCursors().then(() => {
      isSwept = true;
    });
    await Settle();
    expect(isSwept).to.equal(false);
    expect(log.releases).to.equal(0);
    resume();
    await Promise.all([closing, sweeping]);
    expect(log.releases).to.equal(1);
  });
});

describe("the cursor registry", () => {
  GuardTheRegistry();

  it("does not resolve the sweep while a reaper teardown is still on the wire", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1, 2, 3), Rows(4)]);
    log.holdsStatement = CLOSE_AND_ROLLBACK;
    expect(await Read(reqId, open, REAPING)).to.deep.equal([1, 2, 3]);
    const resume = await WhenHeld(log);
    let isSwept = false;
    const sweeping = CloseAllCursors().then(() => {
      isSwept = true;
    });
    await Settle();
    expect(isSwept).to.equal(false);
    expect(log.releases).to.equal(0);
    resume();
    await sweeping;
    expect(log.releases).to.equal(1);
  });

  it("hands every client back before the pool is ended", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1)]);
    log.holdsStatement = CLOSE_AND_ROLLBACK;
    expect(await Read(reqId, open)).to.deep.equal([1]);
    const ending = Read(reqId, open);
    const resume = await WhenHeld(log);
    let checkedOutAtEnd = NOT_OBSERVED;
    let releasesAtEnd = NOT_OBSERVED;
    const disconnecting = SettleBeforeDisconnect(() => {
      checkedOutAtEnd = CountOpenCursors();
      releasesAtEnd = log.releases;
      return Promise.resolve();
    });
    await Settle();
    expect(checkedOutAtEnd).to.equal(NOT_OBSERVED);
    resume();
    await disconnecting;
    expect(checkedOutAtEnd).to.equal(0);
    expect(releasesAtEnd).to.equal(1);
    expect(await ending).to.deep.equal([]);
  });

  it("starts giving the client back with the last batch and answers the empty batch once it is back, where answering it first breaks 'the driver has released it'", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1)]);
    log.holdsStatement = CLOSE_AND_ROLLBACK;
    expect(await Read(reqId, open)).to.deep.equal([1]);
    const resume = await WhenHeld(log);
    let answer: unknown[] | undefined;
    const ending = Read(reqId, open).then((batch) => {
      answer = batch;
    });
    await Settle();
    expect(answer).to.equal(undefined);
    resume();
    await ending;
    expect(answer).to.deep.equal([]);
    expect(log.releases).to.equal(1);
  });

  it("does not resolve the sweep while the end begun with the last batch is on the wire, where an end nothing tracks ends the pool under its client", async () => {
    const log = Recorder();
    const reqId = NextReqId();
    const open = Requesting(log, [Rows(1)]);
    log.holdsStatement = CLOSE_AND_ROLLBACK;
    expect(await Read(reqId, open)).to.deep.equal([1]);
    const resume = await WhenHeld(log);
    let isSwept = false;
    const sweeping = CloseAllCursors().then(() => {
      isSwept = true;
    });
    await Settle();
    expect(isSwept).to.equal(false);
    expect(CountOpenCursors()).to.equal(baseline + 1);
    resume();
    await sweeping;
    expect(log.releases).to.equal(1);
    expect(Count(log, CLOSE_AND_ROLLBACK)).to.equal(1);
    expect(await Read(reqId, open)).to.deep.equal([]);
  });
});

describe("the cursor registry", () => {
  GuardTheRegistry();

  it("rolls back and releases when the BEGIN itself is refused", async () => {
    const log = Recorder();
    const open = Requesting(log, [], BEGIN);
    await Rejection(Read(NextReqId(), open));
    expect(log.statements).to.deep.equal([
      BEGIN,
      DECLARE,
      FETCH,
      ROLLBACK,
      RELEASE,
    ]);
    expect(log.releases).to.equal(1);
    expect(CountOpenCursors()).to.equal(baseline);
  });

  it("sends the DECLARE and the first FETCH before the BEGIN is answered, and stops pipelining once all three have, where awaiting each statement costs three round trips", async () => {
    const log = Recorder();
    log.holdsStatement = BEGIN;
    const reqId = NextReqId();
    const read = Read(reqId, Requesting(log, [Rows(1, 2, 3)]));
    const resume = await WhenHeld(log);
    const sentBeforeBegin = [...log.statements];
    const pipelinedBeforeBegin = [...log.pipelined];
    resume();
    expect(await read).to.deep.equal([1, 2, 3]);
    expect(sentBeforeBegin).to.deep.equal([BEGIN, DECLARE, FETCH]);
    expect(pipelinedBeforeBegin).to.deep.equal([true, true, true]);
    await CloseOneCursor(reqId);
    expect(log.statements).to.deep.equal([
      BEGIN,
      DECLARE,
      FETCH,
      CLOSE_AND_ROLLBACK,
      RELEASE,
    ]);
    expect(log.pipelined).to.deep.equal([true, true, true, false, false]);
  });
});
