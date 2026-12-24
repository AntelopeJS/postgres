import path from "node:path";
import { expect } from "chai";
import { once } from "node:events";
import { type ChildProcess, fork } from "node:child_process";

import { Query } from "../connection";
import { GetOptions } from "../config";

const DATABASE = "antelopejs_started_together";
const PROCESSES = 8;
const ROUNDS = 3;
const TIMEOUT_MS = 60_000;

async function Message(child: ChildProcess): Promise<string> {
  const received: unknown[] = await once(child, "message");
  return String(received[0]);
}

/** Starts the adapter in several processes, which connect once all of them have loaded. */
async function StartTogether(url: string): Promise<string[]> {
  const children = Array.from({ length: PROCESSES }, () =>
    fork(path.join(__dirname, "start-process.js")),
  );
  await Promise.all(children.map(Message));
  const outcomes = children.map(Message);
  for (const child of children) {
    child.send(url);
  }
  return Promise.all(outcomes);
}

describe("processes that start at the same moment", () => {
  after(() => Query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`));

  it("all start, on a new database and on one that already has the functions", async function () {
    this.timeout(TIMEOUT_MS);
    const url = new URL(GetOptions().url);
    url.pathname = `/${DATABASE}`;
    const started = Array.from({ length: PROCESSES }, () => "started");
    await Query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await Query(`CREATE DATABASE ${DATABASE}`);
    for (let round = 0; round < ROUNDS; round++) {
      expect(await StartTogether(url.toString())).to.deep.equal(started);
    }
  });
});
