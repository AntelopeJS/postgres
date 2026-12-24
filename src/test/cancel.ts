import { Query } from "../connection";

function CancelWritesOnServer() {
  return Query(
    "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE state = 'active' AND (query LIKE 'DELETE FROM %' OR query LIKE 'UPDATE %')",
  );
}

/** Answers what `write` answers, or fails with it once the server cancelled it after `limitMs`. */
export async function CancelledAfter<T>(
  limitMs: number,
  write: () => Promise<T>,
): Promise<T> {
  const limit = setTimeout(CancelWritesOnServer, limitMs);
  try {
    return await write();
  } finally {
    clearTimeout(limit);
  }
}
