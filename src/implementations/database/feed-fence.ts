import { LOG, REAPED, SEQ_COLUMN, TXID_COLUMN } from "./changes";

/** Where the server's transactions and the whole log stand in one poll's snapshot. */
export interface LogHorizon {
  snapshot: string;
  next_xid: string;
  newest_seq: string | null;
  reaper_pass: string | null;
}

/** The rows one poll read: all its snapshot sees, or those up to `through` when its batch was full. */
interface ReadRows {
  readonly snapshot: string;
  readonly through?: bigint;
}

/**
 * A `seq` the feed has read up to, the first transaction id not yet assigned at that time, and how
 * many transactions below that id were open when the feed last read up to the `seq`.
 */
interface Fence {
  readonly seq: bigint;
  readonly xid: bigint;
  readonly open: bigint;
}

/**
 * What a feed has read. No unread event can be at or below the watermark. Above it, `read` tells
 * the read rows from the ones that a transaction committed later under a lower `seq`.
 */
export interface FencedFeed {
  watermark: bigint;
  read: ReadRows[];
  fence?: Fence;
  reaperPass?: string | null;
  full: boolean;
}

const NEWEST_SEQ = `(SELECT max(${SEQ_COLUMN})::text FROM ${LOG})`;

/**
 * The select-list expression that answers a {@link LogHorizon}, with `newest_seq` only on request.
 *
 * The change triggers run after the write they log, so a transaction holds its id before it draws a
 * `seq`: every writer of a visible `seq` or a lower one is older than `next_xid`. A snapshot's own
 * `xmax` is no such bound, because it follows the latest transaction to have completed and an open
 * one can be above it. `age` counts from the server's next id. The `xmin` of the reaper's one row
 * identifies its latest pass.
 */
export function Horizon(withNewest: boolean): string {
  return `jsonb_build_object(
    'snapshot', pg_current_snapshot()::text,
    'next_xid', (pg_snapshot_xmax(pg_current_snapshot())::text::bigint
      + age(pg_snapshot_xmax(pg_current_snapshot())::xid))::text,
    'newest_seq', ${withNewest ? NEWEST_SEQ : "NULL"},
    'reaper_pass', (SELECT xmin::text FROM ${REAPED}))`;
}

/** The condition that a log row is not in `read`, whose {@link ReadParams} start at `$first`. */
export function UnreadSql(read: readonly ReadRows[], first: number): string {
  let position = first;
  return read
    .map(({ through }) => {
      const visible = `pg_visible_in_snapshot(${LOG}.${TXID_COLUMN}, $${position++}::pg_snapshot)`;
      return through === undefined
        ? `NOT ${visible}`
        : `NOT (${LOG}.${SEQ_COLUMN} <= $${position++}::bigint AND ${visible})`;
    })
    .join(" AND ");
}

export function ReadParams(read: readonly ReadRows[]): string[] {
  return read.flatMap(({ snapshot, through }) =>
    through === undefined ? [snapshot] : [snapshot, through.toString()],
  );
}

/** Counts the transactions below `xid` still open; ids from the snapshot's `xmax` on count as open. */
function OpenBelow(snapshot: string, xid: bigint): bigint {
  const [, xmax, listed] = snapshot.split(":");
  const open = listed.split(",").filter((id) => id !== "" && BigInt(id) < xid);
  const unlisted = xid - BigInt(xmax);
  return BigInt(open.length) + (unlisted > 0n ? unlisted : 0n);
}

/** Moves the watermark to `seq` if every writer below it has ended, else leaves a fence there. */
function PassOrFence(
  feed: FencedFeed,
  seq: bigint,
  xid: bigint,
  snapshot: string,
): void {
  const open = OpenBelow(snapshot, xid);
  if (open > 0n) {
    feed.fence = { seq, xid, open };
    return;
  }
  feed.fence = undefined;
  if (seq > feed.watermark) {
    feed.watermark = seq;
  }
}

/**
 * Records what a poll read, then moves the watermark as far as its snapshot proves safe.
 * `scannedTo` is the highest `seq` the poll read, if it read any.
 */
export function RecordPoll(
  feed: FencedFeed,
  horizon: LogHorizon,
  scannedTo: bigint | undefined,
): void {
  const { snapshot } = horizon;
  const through = feed.full ? scannedTo : undefined;
  if (through === undefined) {
    feed.read = [{ snapshot }];
    feed.reaperPass = horizon.reaper_pass;
  } else {
    feed.read = feed.read.filter(
      (rows) => rows.through === undefined || rows.through > through,
    );
    feed.read.push({ snapshot, through });
  }
  const { fence } = feed;
  if (fence && (through === undefined || fence.seq <= through)) {
    PassOrFence(feed, fence.seq, fence.xid, snapshot);
  }
  const newest = BigInt(through ?? horizon.newest_seq ?? scannedTo ?? 0n);
  if (!feed.fence && newest > feed.watermark) {
    PassOrFence(feed, newest, BigInt(horizon.next_xid), snapshot);
  }
  feed.read = feed.read.filter(
    (rows) => rows.through === undefined || rows.through > feed.watermark,
  );
}

/**
 * Whether the reaper, whose highest deleted `seq` is `reaped`, can have deleted an event before the
 * feed read it. It cannot have when it has not run since the feed last read everything, nor when
 * every transaction that could still commit an event that low is open.
 */
export function CanHaveLost(
  feed: FencedFeed,
  horizon: LogHorizon,
  reaped: bigint,
): boolean {
  if (reaped <= feed.watermark || horizon.reaper_pass === feed.reaperPass) {
    return false;
  }
  const { fence } = feed;
  return (
    !fence ||
    reaped > fence.seq ||
    OpenBelow(horizon.snapshot, fence.xid) < fence.open
  );
}
