import { expect } from "chai";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ColumnProfile,
  Profile,
  type RelationProfile,
} from "@antelopejs/interface-database-catalog";

import { GetOptions } from "../config";
import { Connect } from "../connection";
import { CLIENT_ROLE } from "./fixture";
import { AsOwner } from "./sales";
import { Trips } from "./received";

const SCHEMA = "in_flight";
const FAILING = { f1: "22012", f2: "2201F", f3: "22P02" };
const NAPPING = ["a", "b", "c", "d"];
const QUERY_TIMEOUT_MS = 300;
const MEASURES = [
  "nulls",
  "range",
  "length",
  "distinct",
  "categories",
  "months",
] as const;

function Measures(column: ColumnProfile) {
  return MEASURES.flatMap((name) => column[name] ?? []);
}

function Columns(profile: RelationProfile, names: string[]): ColumnProfile[] {
  return profile.columns.filter((column) => names.includes(column.name));
}

describe("a profile with its measures in flight", function () {
  this.timeout(60_000);

  before(async () => {
    await AsOwner((owner) =>
      owner.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
        CREATE SCHEMA ${SCHEMA};
        CREATE TABLE ${SCHEMA}.t AS SELECT g AS id, 'v' || g % 4 AS b,
          '2024-01-01'::timestamptz + g * interval '9 days' AS at FROM generate_series(1, 50) g;
        CREATE VIEW ${SCHEMA}.boom AS SELECT 1 / (id - 3) AS f1, id AS a, sqrt(-id::float8) AS f2, b, at,
          ('x' || id)::int AS f3 FROM ${SCHEMA}.t;
        CREATE FUNCTION ${SCHEMA}.nap(int) RETURNS int LANGUAGE plpgsql STABLE
          AS $$ BEGIN PERFORM pg_sleep(0.01); RETURN $1 % 2; END $$;
        CREATE VIEW ${SCHEMA}.slow AS SELECT ${NAPPING.map((name) => `${SCHEMA}.nap(id) AS ${name}`).join(", ")}
          FROM ${SCHEMA}.t WHERE id <= 5;
        GRANT USAGE ON SCHEMA ${SCHEMA} TO ${CLIENT_ROLE};
        GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMA} TO ${CLIENT_ROLE}`),
    );
  });

  after(async () => {
    await AsOwner((owner) => owner.query(`DROP SCHEMA ${SCHEMA} CASCADE`));
  });

  it("measures every column in the round trips of one, a failing first, middle or last column losing only its own measures", async () => {
    const relation = `${SCHEMA}.boom`;
    const fine = ["a", "b", "at"];
    const one = await Trips(() => Profile({ relation, columns: ["a"] }));
    const all = await Trips(() => Profile({ relation }));
    expect(all.trips).to.be.at.most(one.trips + 1);
    for (const [name, code] of Object.entries(FAILING)) {
      const [column] = Columns(all.answer, [name]);
      expect(Measures(column)).to.deep.equal(
        Measures(column).map(() => ({ status: "error", code })),
      );
    }
    const alone = await Profile({ relation, columns: fine });
    expect(Columns(all.answer, fine)).to.deep.equal(alone.columns);
  });

  it("rejects a profile whose connection is killed, and answers the next", async () => {
    let unhandled = 0;
    const record = () => {
      unhandled += 1;
    };
    process.on("unhandledRejection", record);
    try {
      const profiled = Profile({ relation: `${SCHEMA}.slow` }).then(
        () => "answered",
        () => "rejected",
      );
      let killed = 0;
      while (killed === 0) {
        await delay(20);
        killed = await AsOwner(async (owner) => {
          const { rowCount } = await owner.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
              WHERE usename = $1 AND state = 'active' AND query LIKE '%"slow"%'`,
            [CLIENT_ROLE],
          );
          return rowCount ?? 0;
        });
      }
      expect(await profiled).to.equal("rejected");
      const next = await Profile({
        relation: `${SCHEMA}.boom`,
        columns: ["a"],
      });
      expect(next.rows).to.deep.include({ status: "ok" });
      expect(unhandled).to.equal(0);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("answers the same under a query_timeout shorter than the profile and longer than each measure", async () => {
    const relation = `${SCHEMA}.slow`;
    const started = Date.now();
    const unbounded = await Profile({ relation });
    expect(Date.now() - started).to.be.above(2 * QUERY_TIMEOUT_MS);
    const { url, catalog } = GetOptions();
    await Connect({
      mode: "external",
      url,
      catalog,
      pool: { query_timeout: QUERY_TIMEOUT_MS },
    });
    try {
      expect(await Profile({ relation })).to.deep.equal(unbounded);
    } finally {
      await Connect({ mode: "external", url, catalog });
    }
  });
});
