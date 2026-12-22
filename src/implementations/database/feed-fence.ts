import { LOG, SEQ_COLUMN } from "./changes";

/** Where the whole log stands in one poll's snapshot. */
export interface LogHorizon {
  oldest_open_xid: string;
  next_xid: string;
  newest_seq: string;
}

/** The newest `seq` one poll saw, and the first transaction id not yet assigned at that time. */
export interface Fence {
  readonly seq: bigint;
  readonly xid: bigint;
}

export interface FencedFeed {
  watermark: bigint;
  fence?: Fence;
  full: boolean;
}

/**
 * The select-list expression that answers a {@link LogHorizon}.
 *
 * The change triggers run after the write they log, so a transaction holds its id before it draws a
 * `seq`: every writer of a visible `seq` or a lower one is older than `next_xid`. A snapshot's own
 * `xmax` is no such bound, because it follows the latest transaction to have completed and an open
 * one can be above it. `age` counts from the server's next id.
 */
export const HORIZON = `jsonb_build_object(
    'oldest_open_xid', pg_snapshot_xmin(pg_current_snapshot())::text,
    'next_xid', (pg_snapshot_xmax(pg_current_snapshot())::text::bigint
      + age(pg_snapshot_xmax(pg_current_snapshot())::xid))::text,
    'newest_seq', (SELECT COALESCE(max(${SEQ_COLUMN}), 0)::text FROM ${LOG}))`;

/**
 * Moves the watermark to the fence once every writer below it has ended, then sets the next fence.
 * Call it after the poll that read `horizon` moved the watermark over the rows it scanned. A full
 * poll may have left rows of the feed unread below the fence, so it passes nothing.
 */
export function PassFence(feed: FencedFeed, horizon: LogHorizon): void {
  const { fence } = feed;
  if (fence) {
    if (feed.full || BigInt(horizon.oldest_open_xid) < fence.xid) {
      return;
    }
    if (fence.seq > feed.watermark) {
      feed.watermark = fence.seq;
    }
  }
  feed.fence = {
    seq: BigInt(horizon.newest_seq),
    xid: BigInt(horizon.next_xid),
  };
}
