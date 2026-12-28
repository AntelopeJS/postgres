import { QuoteIdentifier } from "./sql";
import type { ResultRow } from "./query";
import { GetOptions, type ResolvedOptions } from "../../config";
import { AcquireClient, RegisterBeforeDisconnect } from "../../connection";

const CURSOR_NAME = QuoteIdentifier("antelopejs_cursor");
const BEGIN = "BEGIN";
const ROLLBACK = "ROLLBACK";
const CLOSE_AND_ROLLBACK = `CLOSE ${CURSOR_NAME}; ${ROLLBACK}`;

/** Nothing left — an empty batch, or a registry holding no cursor the sweep still has work for. */
const EMPTY = 0;

/** The idle timeout of a cursor that never armed a reaper, which no reclaimed cursor can be. */
const UNARMED = 0;

/**
 * How many finished cursors keep the reason they finished before the oldest is forgotten.
 * Reaching the bound is ordinary, so {@link ForgottenRange} decides what a read past it is told.
 */
const REMEMBERED_ENDINGS = 1024;

/** Turns the driver's rows into what the caller asked for — `query.ts:DecodeRows`, bound to one relation. */
type RowDecoder = (rows: ResultRow[]) => unknown[];

/** Where a cursor's dedicated client comes from; production never supplies one. */
type ClientSource = () => Promise<CursorClient>;

/**
 * What a cursor calls on its dedicated client: statements in order, then one release, which
 * destroys the client when `destroy` is true.
 */
export interface CursorClient {
  pipeline: boolean;
  query(text: string, values?: unknown[]): Promise<{ rows: ResultRow[] }>;
  release(destroy?: boolean): void;
}

/**
 * Everything a cursor needs to open, as the caller that compiled it already holds it.
 *
 * The statement is rendered **once** and re-used for the lifetime of the iteration,
 * and `params` binds against it through the extended protocol — `DECLARE … CURSOR FOR <query with
 * $n>` was measured to bind them. The batch count is the one number that cannot join them:
 * `FETCH FORWARD $1` is `42601`, so it reaches the statement as text, which is why `config.ts`
 * refuses a `cursorBatchSize` that is not a positive safe integer.
 *
 * `decode` is a row decoder and never a *result* decoder — see `query.ts:DecodeRows`, which owns
 * why the two differ here.
 *
 * `acquire` is a seam of the same kind as `DecodingContext.resolveOrigin` and for the same reason —
 * production leaves it unset and takes `connection.ts:AcquireClient`, and it exists so a spec can
 * drive the batching, the short-batch detection, the self-reclamation and the teardown paths with
 * no server. This module's failures are leaked pool clients rather than wrong answers, which no
 * conformance assertion can see.
 *
 * **A failed open rolls back before it releases.** A client handed back in an aborted transaction
 * fails the *next unrelated query* with `25P02`, naming nothing about the cursor that broke it. A
 * request that never compiled acquires nothing at all.
 */
export interface CursorRequest {
  readonly sql: string;
  readonly params: unknown[];
  readonly decode: RowDecoder;
  readonly acquire?: ClientSource;
}

/** Compiles the cursor's statement, on the first read of a `reqId` and never again. */
export type CursorOpener = () => Promise<CursorRequest>;

/**
 * Why a cursor stopped, and therefore what a read arriving after it is told.
 * `exhausted`, `closed` and `failed` answer an empty batch; `reaped` and `forgotten` throw instead.
 */
type EndReason = "exhausted" | "closed" | "reaped" | "failed" | "forgotten";

const EXHAUSTED: EndReason = "exhausted";
const CLOSED: EndReason = "closed";
const REAPED: EndReason = "reaped";
const FAILED: EndReason = "failed";
const FORGOTTEN: EndReason = "forgotten";

interface OpenCursor {
  readonly client: CursorClient;
  readonly decode: RowDecoder;
  isDrained: boolean;
  first?: { rows: ResultRow[] };
  timer?: NodeJS.Timeout;
}

interface CursorState {
  chain: Promise<unknown>;
  cursor?: OpenCursor;
  isOpening: boolean;
  isClosing: boolean;
  idleTimeoutMs: number;
  reason?: EndReason;
}

/**
 * The lowest and highest `reqId` whose ending `REMEMBERED_ENDINGS` has actually dropped.
 * It spans the evicted ids at both ends, so an id inside it is refused rather than re-opened.
 */
interface ForgottenRange {
  readonly lowest: number;
  readonly highest: number;
}

type EndedAnswer = (reqId: number, state: CursorState) => unknown[];

const cursors = new Map<number, CursorState>();
const retired: number[] = [];

let forgotten: ForgottenRange | undefined;
let isSweeping = false;

function Ignore() {}

/** Runs a teardown step whose failure matters less than the client it is giving back. */
function Quietly(step: () => void): Promise<void> {
  return Promise.resolve().then(step).then(Ignore, Ignore);
}

function Done(): unknown[] {
  return [];
}

function ReclaimedMessage(reqId: number, idleTimeoutMs: number): string {
  return `cursor ${reqId} was reclaimed after ${idleTimeoutMs} ms idle (cursorIdleTimeoutMs) and cannot be resumed; re-run the query`;
}

function Reclaimed(reqId: number, state: CursorState): never {
  throw new Error(ReclaimedMessage(reqId, state.idleTimeoutMs));
}

function ForgottenMessage(reqId: number): string {
  return `cursor ${reqId} has already ended and how it ended is no longer remembered, more than ${REMEMBERED_ENDINGS} cursors having ended since; re-run the query`;
}

function Forgotten(reqId: number): never {
  throw new Error(ForgottenMessage(reqId));
}

const ENDED_ANSWERS: Record<EndReason, EndedAnswer> = {
  [EXHAUSTED]: Done,
  [CLOSED]: Done,
  [FAILED]: Done,
  [REAPED]: Reclaimed,
  [FORGOTTEN]: Forgotten,
};

function IsLive(state: CursorState): boolean {
  return state.reason === undefined;
}

/** True while a pool client is out on this state's behalf — being acquired, held, or being given back. */
function HoldsClient(state: CursorState): boolean {
  return state.isOpening || state.cursor !== undefined;
}

/** A state the disconnect sweep still has work for: not yet ended, or ended and still holding on. */
function IsPending(state: CursorState): boolean {
  return IsLive(state) || HoldsClient(state);
}

function PendingReqIds(): number[] {
  return [...cursors.entries()]
    .filter(([, state]) => IsPending(state))
    .map(([reqId]) => reqId);
}

/** Widens the range of `reqId`s whose ending has been dropped. */
function Evicted(reqId: number) {
  forgotten = forgotten
    ? {
        lowest: Math.min(forgotten.lowest, reqId),
        highest: Math.max(forgotten.highest, reqId),
      }
    : { lowest: reqId, highest: reqId };
}

/** A `reqId` the registry no longer holds because its ending was evicted, not because it is new. */
function WasForgotten(reqId: number): boolean {
  return (
    forgotten !== undefined &&
    reqId >= forgotten.lowest &&
    reqId <= forgotten.highest
  );
}

/** Records an ending and drops the oldest; only a state that holds nothing is ever queued. */
function Forget(reqId: number) {
  retired.push(reqId);
  while (retired.length > REMEMBERED_ENDINGS) {
    const dropped = retired.shift();
    if (dropped === undefined) {
      break;
    }
    cursors.delete(dropped);
    Evicted(dropped);
  }
}

/**
 * Ends the state once and for all, answering whether this call is the one that ended it.
 * Five paths reach {@link Teardown}, and only the caller that gets `true` may release the client.
 */
function Retire(reqId: number, state: CursorState, reason: EndReason): boolean {
  if (!IsLive(state)) {
    return false;
  }
  state.reason = reason;
  if (!HoldsClient(state)) {
    Forget(reqId);
  }
  return true;
}

/** One state per `reqId` for its whole life, so no read can ever hold a state the registry replaced. */
function Registered(reqId: number): CursorState {
  const known = cursors.get(reqId);
  if (known) {
    return known;
  }
  const state: CursorState = {
    chain: Promise.resolve(),
    isOpening: false,
    isClosing: false,
    idleTimeoutMs: UNARMED,
  };
  cursors.set(reqId, state);
  if (WasForgotten(reqId)) {
    Retire(reqId, state, FORGOTTEN);
  }
  return state;
}

function DeclareStatement(sql: string): string {
  return `DECLARE ${CURSOR_NAME} NO SCROLL CURSOR FOR ${sql}`;
}

function FetchStatement(batchSize: number): string {
  return `FETCH FORWARD ${batchSize} FROM ${CURSOR_NAME}`;
}

/**
 * Ends the cursor's transaction with `ending`, then gives the client back to the pool, or destroys
 * it when `ending` failed, since its session may still be in the transaction.
 */
async function Discard(client: CursorClient, ending: string): Promise<void> {
  let hasFailed = false;
  try {
    await client.query(ending);
  } catch {
    hasFailed = true;
  }
  await Quietly(() => client.release(hasFailed));
}

/**
 * Opens the cursor and its first batch in one round trip and one `query_timeout`, throwing the
 * first error. Pipelining ends once all three answered. `pg-native` (it has `native`) is not
 * pipelined: it drops SQLSTATEs.
 */
async function Declare(
  request: CursorRequest,
  batchSize: number,
): Promise<OpenCursor> {
  const client: CursorClient = await (request.acquire ?? AcquireClient)();
  client.pipeline = !("native" in client);
  const sent = [
    client.query(BEGIN),
    client.query(DeclareStatement(request.sql), request.params),
    client.query(FetchStatement(batchSize)),
  ];
  try {
    const [, , first] = await Promise.all(sent);
    client.pipeline = false;
    return { client, decode: request.decode, isDrained: false, first };
  } catch (err) {
    await Promise.allSettled(sent);
    client.pipeline = false;
    await Discard(client, ROLLBACK);
    throw err;
  }
}

function ClearReaper(cursor: OpenCursor) {
  if (cursor.timer) {
    clearTimeout(cursor.timer);
    cursor.timer = undefined;
  }
}

/**
 * Closes the cursor, gives the client back and ends the state, whoever asked and however often,
 * in one round trip. After a failed `FETCH` it only rolls back, since the aborted transaction
 * refuses `CLOSE`.
 */
async function Teardown(
  reqId: number,
  state: CursorState,
  reason: EndReason,
): Promise<void> {
  const cursor = state.cursor;
  if (!Retire(reqId, state, reason) || !cursor) {
    return;
  }
  ClearReaper(cursor);
  await Discard(
    cursor.client,
    reason === FAILED ? ROLLBACK : CLOSE_AND_ROLLBACK,
  );
  state.cursor = undefined;
  Forget(reqId);
}

/**
 * Reclaims the cursor only if the timer that fired is still its current one; a read may have re-armed it.
 *
 * A drained cursor has already handed over every row, so reclaiming it ends it as exhausted: the read
 * that comes for the empty batch gets it, for as long as that ending is among the
 * `REMEMBERED_ENDINGS` most recent ones.
 */
async function Expire(
  reqId: number,
  state: CursorState,
  timer: NodeJS.Timeout,
): Promise<void> {
  const cursor = state.cursor;
  if (cursor?.timer !== timer) {
    return;
  }
  await Teardown(reqId, state, cursor.isDrained ? EXHAUSTED : REAPED);
}

/** Queues the reclaim behind whatever the entry is already doing, so it cannot cut into a read. */
function Reap(reqId: number, state: CursorState, timer: NodeJS.Timeout) {
  state.chain = state.chain
    .then(() => Expire(reqId, state, timer))
    .then(Ignore, Ignore);
}

/** Arms the idle reclaim; the timer is `unref`'d so it cannot hold the event loop open. */
function ArmReaper(
  reqId: number,
  state: CursorState,
  cursor: OpenCursor,
  idleTimeoutMs: number,
) {
  const timer = setTimeout(() => Reap(reqId, state, timer), idleTimeoutMs);
  timer.unref();
  cursor.timer = timer;
  state.idleTimeoutMs = idleTimeoutMs;
}

/** At most one round trip; a batch shorter than the count asked for is the end of the cursor. */
async function FetchBatch(
  cursor: OpenCursor,
  batchSize: number,
): Promise<unknown[]> {
  const fetched =
    cursor.first ?? (await cursor.client.query(FetchStatement(batchSize)));
  cursor.first = undefined;
  cursor.isDrained = fetched.rows.length < batchSize;
  return cursor.decode(fetched.rows);
}

async function Fetched(
  reqId: number,
  state: CursorState,
  cursor: OpenCursor,
  batchSize: number,
): Promise<unknown[]> {
  try {
    return await FetchBatch(cursor, batchSize);
  } catch (err) {
    await Teardown(reqId, state, FAILED);
    throw err;
  }
}

/** Holds the acquiring flag across the whole open, so the sweep can see a client on its way out. */
async function Opened(
  state: CursorState,
  open: CursorOpener,
  batchSize: number,
): Promise<OpenCursor> {
  state.isOpening = true;
  try {
    return await Declare(await open(), batchSize);
  } finally {
    state.isOpening = false;
  }
}

async function Established(
  reqId: number,
  state: CursorState,
  open: CursorOpener,
  batchSize: number,
): Promise<OpenCursor> {
  if (state.cursor) {
    return state.cursor;
  }
  try {
    const cursor = await Opened(state, open, batchSize);
    state.cursor = cursor;
    return cursor;
  } catch (err) {
    Retire(reqId, state, FAILED);
    throw err;
  }
}

async function Advance(
  reqId: number,
  state: CursorState,
  open: CursorOpener,
  options: ResolvedOptions,
): Promise<unknown[]> {
  if (isSweeping) {
    await Teardown(reqId, state, CLOSED);
  }
  if (state.reason) {
    return ENDED_ANSWERS[state.reason](reqId, state);
  }
  if (state.isClosing) {
    return Done();
  }
  const cursor = await Established(reqId, state, open, options.cursorBatchSize);
  ClearReaper(cursor);
  const batch = cursor.isDrained
    ? Done()
    : await Fetched(reqId, state, cursor, options.cursorBatchSize);
  if (batch.length === EMPTY) {
    await Teardown(reqId, state, EXHAUSTED);
    return batch;
  }
  ArmReaper(reqId, state, cursor, options.cursorIdleTimeoutMs);
  return state.isClosing ? Done() : batch;
}

/**
 * Answers the next batch of the cursor named by `reqId`, opening it through `open` if it is unknown.
 *
 * A batch is the decoded rows of one `FETCH FORWARD cursorBatchSize`, handed over whole, so the
 * interface pays its per-read cost once per round trip rather than once per row. An empty batch
 * means the cursor has released its client and answers nothing more.
 *
 * Every read on one `reqId` is chained onto the last, the open included. node-postgres serializes
 * queries on a client, so the wire is never corrupted, but two overlapping reads would both fetch
 * and hand over their batches in whichever order they settled — and two overlapping *first* reads
 * would open two cursors and leak the client of whichever lost the registration. The consumer's
 * `next()` prevents neither.
 *
 * Chaining orders those reads; it does not end them. A read can still arrive on a cursor that is
 * already gone — a read after the empty batch, a read issued while `CloseCursor` is in flight, a
 * read racing the disconnect sweep, or one on a `reqId` whose ending is old enough to have been
 * forgotten — so a cursor that has stopped stays stopped and answers from how it stopped.
 * `EndReason` carries which answer and why, and the two that throw are the reclaimed cursor and the
 * forgotten one.
 *
 * A batch shorter than the configured count means the cursor is exhausted, so it is handed over
 * without a further round trip and the read after it tears the cursor down and answers the empty
 * batch. Nothing asks for that: the contract's own suite iterates to completion and never closes,
 * so self-reclaim is the only thing between this adapter and one leaked pool client per iteration.
 * The cursor stays live until that read rather than ending with its last batch, because an ending
 * is only remembered for `REMEMBERED_ENDINGS` others, and the empty batch is still owed.
 *
 * The idle timeout runs from the read that hands a batch over to the next read, so a consumer has
 * `cursorIdleTimeoutMs` to work through `cursorBatchSize` rows before the cursor is reclaimed.
 *
 * The options are read here, synchronously, rather than inside the machinery, so that a spec can
 * drive a cursor through a temporary configuration without the set outliving the call.
 */
export function ReadCursorBatch(
  reqId: number,
  open: CursorOpener,
): Promise<unknown[]> {
  const options = GetOptions();
  const state = Registered(reqId);
  const next = state.chain.then(() => Advance(reqId, state, open, options));
  state.chain = next.then(Ignore, Ignore);
  return next;
}

/**
 * Closes the cursor named by `reqId`, behind whatever read is still in flight on it.
 *
 * Total, as the contract requires: it is called for a `reqId` that never opened, and twice for one
 * that did, and it neither throws nor rejects on either. The chaining is not tidiness — this is the
 * path `IterableCursor.return()` takes when a `for await` breaks in the middle of a `next()`, so
 * the read it has to wait for is usually still on the wire. Waiting on the chain is also what makes
 * this the sweep's one primitive: a teardown another path already started is itself on the chain, so
 * a close behind it resolves only once that teardown has released.
 *
 * The close marks the state before it waits, so a read in flight answers the empty batch rather
 * than rows the consumer has already let go of, and a read that has not started yet opens nothing.
 *
 * **A close for a `reqId` that never opened registers it and ends it, rather than doing nothing.**
 * Nothing orders a close against a first read — `IterableCursor.return()` on a cursor that was
 * built and never iterated arrives here first — and a `reqId` left unregistered still looks new to
 * the next read, which opens it: a client acquired, the query declared and row 0 served *after* the
 * consumer closed the iterator. So it is an ending that has to be remembered because the `reqId` can
 * come back, exactly as a forgotten one is, and it costs one entry in the endings map and no client
 * at all.
 */
export function CloseOneCursor(reqId: number): Promise<void> {
  const state = Registered(reqId);
  state.isClosing = true;
  const closed = state.chain.then(() => Teardown(reqId, state, CLOSED));
  state.chain = closed.then(Ignore, Ignore);
  return closed;
}

/**
 * Closes every open cursor, and is registered to run before the pool is ended.
 *
 * `pool.end()` was measured not to resolve while a client is checked out, so a cursor left open
 * hangs `destroy()` and the `Disconnect()` inside `Connect()` alike. It acquires nothing — every
 * entry it walks already holds its client, or is about to give it back.
 *
 * A snapshot of the registry is not enough on its own: a read arriving while the sweep runs would
 * register after the snapshot was taken and open a client that nothing then closes, which is
 * `pool.end()` hanging on a client checked out during the very sweep that exists to prevent it. So
 * the sweep latches, every read that starts while it is latched ends its cursor instead of opening
 * one, and the loop runs until nothing is left pending.
 *
 * **Pending, not live.** A state marked ended is still a round trip away from having released,
 * and a sweep that filtered on liveness would step straight over it and end the pool underneath a
 * checked-out client — the same hang, reached from a self-reclaim, an explicit close or a reap
 * instead of from an untouched cursor.
 */
export async function CloseAllCursors(): Promise<void> {
  isSweeping = true;
  try {
    let pending = PendingReqIds();
    while (pending.length > EMPTY) {
      await Promise.all(pending.map((reqId) => CloseOneCursor(reqId)));
      pending = PendingReqIds();
    }
  } finally {
    isSweeping = false;
  }
}

/**
 * How many cursors hold a pool client, are acquiring one, or are giving one back.
 *
 * The question is "what is checked out", which is the only question this module's failures show up
 * in, so a cursor counts from the moment its open starts until its `release()` has returned —
 * including the whole of a teardown, which is marked ended long before the client is back.
 */
export function CountOpenCursors(): number {
  return [...cursors.values()].filter(HoldsClient).length;
}

RegisterBeforeDisconnect(CloseAllCursors);
