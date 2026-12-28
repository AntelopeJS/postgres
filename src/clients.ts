import type { Pool, PoolClient } from "pg";

const POOL_ENDED =
  "the PostgreSQL pool ended before it had a connection to give, so nothing ran";

/**
 * Lends the connections of one pool, and answers the requests that still wait when the pool ends.
 * `pg-pool` ends without answering its queue, which would leave those callers waiting for good.
 */
export class Clients {
  /** What refuses each request that the pool queued, oldest first, until the request is answered. */
  private readonly queued = new Set<() => void>();

  public constructor(public readonly pool: Pool) {}

  public connect(): Promise<PoolClient> {
    const waiting = this.pool.waitingCount;
    const lent = this.pool.connect();
    if (this.pool.waitingCount === waiting) {
      return lent;
    }
    return new Promise((resolve, reject) => {
      const refuse = () => reject(new Error(POOL_ENDED));
      this.queued.add(refuse);
      void lent.then(resolve, reject).finally(() => this.queued.delete(refuse));
    });
  }

  /**
   * Ends the pool, which resolves once every lent client is back, and refuses what is in its queue
   * first. The pool serves that queue in order, so what is left of it is the end of `queued`: a
   * request before that has a connection on its way, and is answered.
   */
  public async end(): Promise<void> {
    const served = this.queued.size - this.pool.waitingCount;
    for (const refuse of [...this.queued].slice(served)) {
      refuse();
    }
    await this.pool.end();
  }
}
