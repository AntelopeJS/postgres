import { expect } from "chai";
import {
  CheckReference,
  Profile,
} from "@antelopejs/interface-database-catalog";

import { CLIENT_ROLE } from "./fixture";
import { AsOwner } from "./sales";

const SCHEMA = "dot.ted";
const QUOTED = `"${SCHEMA}"`;
const PARENT = `${SCHEMA}.parent`;
const CHILD = `${SCHEMA}.child`;

const TABLES = `
  DROP SCHEMA IF EXISTS ${QUOTED} CASCADE;
  CREATE SCHEMA ${QUOTED};
  CREATE TABLE ${QUOTED}.parent (
    id int PRIMARY KEY, whole int, ratio numeric(6,2), day date, at timestamp, moment timestamptz);
  CREATE TABLE ${QUOTED}.child (
    id int PRIMARY KEY, parent_id int REFERENCES ${QUOTED}.parent (id),
    price numeric(10,2), rate real, big bigint, day date, at timestamp, word text);
  INSERT INTO ${QUOTED}.parent VALUES
    (1, 5, 0.1, '2026-01-02', '2026-01-02', '2026-01-02T00:00:00Z'),
    (2, 6, 2.5, '2026-01-03', '2026-01-03 06:00', '2026-01-03T06:00:00Z'),
    (3, 7, 3, '2026-01-04', '2026-01-04', '2026-01-04T00:00:00Z');
  INSERT INTO ${QUOTED}.child VALUES
    (1, 1, 5, 0.1, 5, '2026-01-02', '2026-01-02', '5'),
    (2, 1, 6.5, 2.5, 6, '2026-01-03', '2026-01-03 06:00', '6');
  GRANT USAGE ON SCHEMA ${QUOTED} TO ${CLIENT_ROLE};
  GRANT SELECT ON ALL TABLES IN SCHEMA ${QUOTED} TO ${CLIENT_ROLE};`;

interface Containment {
  from: string;
  to: string;
  held: number;
}

const CONTAINMENTS: Containment[] = [
  { from: "price", to: "whole", held: 0.5 },
  { from: "big", to: "whole", held: 1 },
  { from: "rate", to: "ratio", held: 1 },
  { from: "day", to: "at", held: 0.5 },
  { from: "day", to: "moment", held: 0.5 },
  { from: "at", to: "moment", held: 1 },
  { from: "at", to: "day", held: 0.5 },
  { from: "word", to: "whole", held: 1 },
  { from: "day", to: "whole", held: 0 },
];

describe("references between relations whose names or types differ", () => {
  before(() => AsOwner((client) => client.query(TABLES)));

  after(() =>
    AsOwner((client) => client.query(`DROP SCHEMA ${QUOTED} CASCADE`)),
  );

  it("measures the fan-out of a foreign key in a schema whose name has a dot", async () => {
    const { references } = await Profile({ relation: CHILD });
    expect(references).to.deep.equal([
      {
        reference: {
          name: "child_parent_id_fkey",
          from: { relation: CHILD, columns: ["parent_id"] },
          to: { relation: PARENT, columns: ["id"] },
        },
        fanOut: {
          status: "ok",
          value: { average: 2, max: 2, parentsWithoutChildren: 2 },
        },
      },
    ]);
  });

  for (const { from, to, held } of CONTAINMENTS) {
    it(`finds ${held} of the values of ${from} in ${to}`, async () => {
      const match = await CheckReference({
        from: { relation: CHILD, column: from },
        to: { relation: PARENT, column: to },
      });
      expect(match).to.deep.equal({
        status: "ok",
        value: {
          containment: held,
          checkedRows: 2,
          sampled: false,
          targetIsKey: false,
        },
      });
    });
  }
});
