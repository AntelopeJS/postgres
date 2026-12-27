import path from "node:path";
import { Client } from "pg";
import { expect } from "chai";
import { once } from "node:events";
import { type ChildProcess, fork } from "node:child_process";

import { Query } from "../connection";
import { GetOptions } from "../config";

const DATABASE = "antelopejs_started_together";
const PROCESSES = 8;
const ROUNDS = 3;
const TIMEOUT_MS = 60_000;

const CONFLICTING_FUNCTION = `CREATE SCHEMA __antelope;
  CREATE FUNCTION __antelope.changes_modified() RETURNS integer LANGUAGE sql AS 'SELECT 1'`;

async function Message(child: ChildProcess): Promise<string> {
  const received: unknown[] = await once(child, "message");
  return String(received[0]);
}

/** Starts the adapter in several processes, which connect once all of them have loaded. */
async function StartTogether(
  url: string,
  processes: number,
): Promise<string[]> {
  const children = Array.from({ length: processes }, () =>
    fork(path.join(__dirname, "start-process.js")),
  );
  await Promise.all(children.map(Message));
  const outcomes = children.map(Message);
  for (const child of children) {
    child.send(url);
  }
  return Promise.all(outcomes);
}

function DropDatabase() {
  return Query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
}

async function NewDatabase(): Promise<string> {
  await DropDatabase();
  await Query(`CREATE DATABASE ${DATABASE}`);
  const url = new URL(GetOptions().url);
  url.pathname = `/${DATABASE}`;
  return url.toString();
}

describe("processes that start at the same moment", () => {
  after(DropDatabase);

  it("all start, on a new database and on one that already has the functions", async function () {
    this.timeout(TIMEOUT_MS);
    const url = await NewDatabase();
    const started = Array.from({ length: PROCESSES }, () => "started");
    for (let round = 0; round < ROUNDS; round++) {
      expect(await StartTogether(url, PROCESSES)).to.deep.equal(started);
    }
  });
});

describe("a process that cannot create what the adapter needs", () => {
  after(DropDatabase);

  it("names the one statement that failed, not the message that carried it", async function () {
    this.timeout(TIMEOUT_MS);
    const url = await NewDatabase();
    const client = new Client({ connectionString: url });
    await client.connect();
    await client.query(CONFLICTING_FUNCTION).finally(() => client.end());
    const [outcome] = await StartTogether(url, 1);
    expect(outcome).to.match(
      /^Error: Migrating schema '__antelope' failed on statement: CREATE OR REPLACE FUNCTION "__antelope"\."changes_modified"\(\)/,
    );
    expect(outcome).to.match(
      / — cannot change return type of existing function$/,
    );
    expect(outcome.match(/\bCREATE\b/g)).to.have.length(1);
  });
});
