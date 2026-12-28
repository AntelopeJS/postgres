---
title: Change feeds
description: How the PostgreSQL module's change feeds work, a durable log with a pull-based reader, and what that design guarantees and cannot see.
mode: explanation
---

A change feed is a durable log plus a pull-based reader. This page covers the ordering guarantee, the retention contract, and what a feed cannot see by design.

`table.changes()` returns an async iterable of `{ changeType, oldValue?, newValue? }`. You must iterate it, and it must be the last stage of a query.

```typescript fragment
for await (const change of table
  .filter((d) => d.key("price").lt(100))
  .changes()) {
  console.log(change.changeType, change.oldValue, change.newValue);
}
```

Statement-level triggers capture writes into an unlogged `__antelope.changes` table, and readers poll that table. The adapter installs the triggers on a table the first time something watches it and never removes them. From then on, a table that was watched once costs one log row per write, whoever the writer is. A timer inside each connected adapter process trims the log. A deployment that is entirely down therefore leaves the log to grow with whatever else still writes to those tables. Only one process trims per pass, however many you run.

## Ordering

Per-row order is guaranteed. Two writers to the same row serialize on its lock, so their events arrive in commit order.

Each read of the log delivers every event committed since the previous read, in the order the events were written. So when a transaction writes first but commits last, its events arrive after those of the transaction that committed before it. A full batch stops early, and the next read continues with what is left. The events of a large transaction can therefore arrive in several batches.

An open transaction delays only its own events. While a writing transaction stays open anywhere in the database, each read scans again the events that the table logged since that transaction began, so reads get slower the longer it lasts. A read-only transaction has no such cost.

## Delivery when a feed opens

A feed delivers exactly the events committed after it opened. That includes the events of a transaction that was already open at that moment, whenever it wrote them. An event committed before the feed opened is not delivered.

## Retention

Retention is a contract. The adapter deletes events older than `changeRetentionMs`, five minutes by default. A consumer that stalls longer than that is ended with an error that names the events it lost, so it never falls out of sync without a signal. A writing transaction that stays open longer than `changeRetentionMs` can end a feed with the same error, because the adapter then cannot prove that the events it deleted had all been read. A feed also ends if the server restarts, because the log does not survive a restart.

When no table in the database has ever been watched and the log is empty, the adapter looks for old events once an hour instead of every half `changeRetentionMs`, so a database that pauses when idle can pause, and opening a feed ends this at once. Events that another process logged before it exited can then stay up to an hour longer than `changeRetentionMs`.

## Filtered feeds

A filtered feed shows a row's whole lifetime. The adapter evaluates the predicate on both sides of an event and delivers the event if either side matched. You see rows enter and leave the filter, as well as change within it. `changeType` describes what happened to the row, not to its membership, so entering and leaving are both `modified`. Compare `oldValue` and `newValue` to tell them apart.

`oldValue` and `newValue` follow the operation, not the filter. An `added` event carries no `oldValue` and a `removed` one no `newValue`, and the key is absent, not set to `undefined`. A `modified` event always carries both, also when one side no longer matches the filter. That is how you see what a row looked like before it left.

The stages accepted before `changes()` are `filter`, `map`, `pluck`, `without`, `key`, `default`, `get`, `getAll`, `between` and `lookup`. A `lookup` resolves against the other table as of delivery, not as of the event. On a feed, `get(k)` is the predicate alone. On the read path, `get(k)` also picks the lowest `_instance`, a rule that bounds a relation. A stream of independent events has nothing for that rule to bound.

## Feeds never time out

A quiet table and an abandoned consumer look the same to the adapter. Both sit on a read that has not been answered, and a feed holds no connection to reclaim. Only two things end a feed: you close it, or it hits one of the two losses above. The adapter retries a transient connection failure instead of ending the feed, because reading again from the watermark is idempotent. After a full batch it retries the first failure at once. After any other failure it waits for `changePollIntervalMs` or a notification before it reads again.

## What a feed cannot see

`TRUNCATE` fires no row triggers, and neither does a destructive migration that rewrites a column. The contract has no `includeInitial`. A consumer that builds a mirror must open the feed first, then read the table, then remove duplicates. Reading first races the feed and loses every write in between.
