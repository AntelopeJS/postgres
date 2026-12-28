import { expect } from "chai";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "pg";
import {
  ListRelations,
  type RelationSummary,
} from "@antelopejs/interface-database-catalog";

import { GetOptions } from "../config";
import { Connect } from "../connection";
import { CLIENT_ROLE } from "./fixture";
import { Trips } from "./received";
import { AsOwner } from "./sales";

const SCHEMA = "view_estimates";
const ONE_VIEW = "view_estimates_one";
const DROWSY_VIEWS = 12;

function Estimate(relations: RelationSummary[], name: string) {
  const found = relations.find((relation) => relation.name === name);
  return (
    found && { estimatedRows: found.estimatedRows, estimate: found.estimate }
  );
}

function Views(relations: RelationSummary[]): RelationSummary[] {
  return relations.filter((relation) => relation.kind === "view");
}

/** Waits until `sql`, run by the fixture's owner, answers a row. */
async function Until(owner: Client, sql: string): Promise<void> {
  while ((await owner.query(sql)).rowCount === 0) {
    await delay(20);
  }
}

describe("the row estimates of a list's views", function () {
  this.timeout(60_000);

  before(async () => {
    const drowsy = Array.from(
      { length: DROWSY_VIEWS },
      (_, index) =>
        `CREATE VIEW ${SCHEMA}.v_s${index} AS SELECT * FROM ${SCHEMA}.a WHERE id = ${SCHEMA}.drowsy()`,
    );
    await AsOwner((owner) =>
      owner.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
        DROP SCHEMA IF EXISTS ${ONE_VIEW} CASCADE;
        CREATE SCHEMA ${SCHEMA};
        CREATE SCHEMA ${ONE_VIEW};
        CREATE TABLE ${SCHEMA}.a AS SELECT generate_series(1, 100) AS id;
        CREATE TABLE ${SCHEMA}.b AS SELECT generate_series(1, 100) AS id;
        ANALYZE ${SCHEMA}.a, ${SCHEMA}.b;
        CREATE VIEW ${SCHEMA}.v_a AS SELECT * FROM ${SCHEMA}.a;
        CREATE VIEW ${SCHEMA}.v_b AS SELECT * FROM ${SCHEMA}.b;
        CREATE FUNCTION ${SCHEMA}.boom() RETURNS int LANGUAGE plpgsql IMMUTABLE
          AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
        CREATE FUNCTION ${SCHEMA}.drowsy() RETURNS int LANGUAGE plpgsql IMMUTABLE
          AS $$ BEGIN PERFORM pg_sleep(0.03); RETURN 5; END $$;
        CREATE VIEW ${SCHEMA}.v_bad AS SELECT * FROM ${SCHEMA}.a WHERE id = ${SCHEMA}.boom();
        ${drowsy.join(";\n")};
        CREATE VIEW ${ONE_VIEW}.v AS SELECT * FROM ${SCHEMA}.a;
        GRANT USAGE ON SCHEMA ${SCHEMA}, ${ONE_VIEW} TO ${CLIENT_ROLE};
        GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMA} TO ${CLIENT_ROLE};
        GRANT SELECT ON ALL TABLES IN SCHEMA ${ONE_VIEW} TO ${CLIENT_ROLE}`),
    );
  });

  after(async () => {
    await AsOwner((owner) =>
      owner.query(`DROP SCHEMA ${SCHEMA}, ${ONE_VIEW} CASCADE`),
    );
  });

  it("estimates every view in the round trips of one, a view that fails to plan losing only its own estimate", async () => {
    const one = await Trips(() => ListRelations([ONE_VIEW]));
    const all = await Trips(() => ListRelations([SCHEMA]));
    expect(all.trips).to.be.at.most(one.trips + 1);
    expect(Estimate(all.answer, "v_bad")).to.deep.equal({
      estimatedRows: null,
      estimate: null,
    });
    expect(
      Views(all.answer)
        .filter((view) => view.name !== "v_bad")
        .map((view) => view.estimate),
    ).to.deep.equal(Array(DROWSY_VIEWS + 2).fill("plan"));
  });

  it("lets a migration alter a table whose view the list estimated while the list waits on another", async () => {
    await AsOwner(async (migration) => {
      await migration.query(`BEGIN; SET LOCAL deadlock_timeout = 10;
        LOCK TABLE ${SCHEMA}.b IN ACCESS EXCLUSIVE MODE`);
      const listed = ListRelations([SCHEMA]).then(
        (relations) => Estimate(relations, "v_b")?.estimate,
        String,
      );
      try {
        await Until(
          migration,
          `SELECT 1 FROM pg_locks WHERE relation = '${SCHEMA}.b'::regclass AND NOT granted`,
        );
        await migration.query(`ALTER TABLE ${SCHEMA}.a ADD COLUMN c int`);
      } finally {
        await migration.query("ROLLBACK");
      }
      expect(await listed).to.equal("plan");
    });
  });

  it("lists on a pool of one client whose connection is killed mid-list, losing only the estimate it was planning", async () => {
    const { url, catalog } = GetOptions();
    await Connect({ mode: "external", url, catalog, pool: { max: 1 } });
    try {
      let isListed = false;
      const listed = ListRelations([SCHEMA]).finally(() => {
        isListed = true;
      });
      const killed = await AsOwner(async (owner) => {
        while (!isListed) {
          const { rowCount } = await owner.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
              WHERE usename = $1 AND state = 'active' AND query LIKE '%EXPLAIN%v_s%'`,
            [CLIENT_ROLE],
          );
          if (rowCount) {
            return rowCount;
          }
          await delay(20);
        }
        return 0;
      });
      const lost = Views(await listed).filter(
        (view) => view.name !== "v_bad" && view.estimate === null,
      );
      expect({ killed, lost: lost.length }).to.deep.equal({
        killed: 1,
        lost: 1,
      });
    } finally {
      await Connect({ mode: "external", url, catalog });
    }
  });
});
