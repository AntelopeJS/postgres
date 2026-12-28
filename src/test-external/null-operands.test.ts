import { expect } from "chai";
import type { ValueProxy } from "@antelopejs/interface-database";
import { Schema } from "@antelopejs/interface-database/schema";

import { WaitForSchemaReady } from "../implementations/database/schema";
import { CLIENT_ROLE } from "./fixture";
import {
  AsOwner,
  Native,
  REGISTRATION_TIMEOUT_MS,
  type SalesRow,
  type SalesTables,
} from "./sales";

const SCHEMA = "null_operands";
const TABLE = `${SCHEMA}.levels`;

/** The integer types, then the reference: a `numeric` column holding the same values. */
const INTEGER_COLUMNS = ["small", "medium", "big"] as const;
const COLUMNS = [...INTEGER_COLUMNS, "exact"] as const;
const ORDERINGS = ["gt", "ge", "lt", "le"] as const;

/** The smallest value of each type, an ordinary one and NULL: a NULL operand orders none of them. */
const ROWS = `INSERT INTO ${TABLE} (id, small, medium, big, exact, note) VALUES
  (1, 1, 1, 1, 1, 'old'),
  (2, -32768, -2147483648, -9223372036854775808, -9223372036854775808, 'old'),
  (3, NULL, NULL, NULL, NULL, 'old')`;

let schema: Schema<SalesTables>;

function Levels() {
  return schema.instance().table("levels");
}

type LevelRow = ValueProxy<SalesRow>;

const OPERANDS = [
  { name: "null", operand: () => null },
  { name: "an absent key", operand: (row: LevelRow) => row.key("missing") },
];

async function Notes(): Promise<string[]> {
  const rows = await Native<{ note: string }>(
    `SELECT note FROM ${TABLE} ORDER BY id`,
  );
  return rows.map((row) => row.note);
}

describe("ordering an external integer column against a null operand", () => {
  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    await AsOwner(async (owner) => {
      await owner.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await owner.query(`CREATE SCHEMA ${SCHEMA}`);
      await owner.query(
        `CREATE TABLE ${TABLE} (id int PRIMARY KEY, small int2, medium int4, big int8, exact numeric, note text)`,
      );
      await owner.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO ${CLIENT_ROLE}`);
      await owner.query(`GRANT ALL ON ${TABLE} TO ${CLIENT_ROLE}`);
    });
    schema = new Schema<SalesTables>(SCHEMA, {
      levels: {
        fields: {
          _id: "string",
          small: "number",
          medium: "number",
          big: "number",
          exact: "number",
          note: "string",
        },
        indexes: {},
      },
    });
    await WaitForSchemaReady(SCHEMA);
  });

  beforeEach(async () => {
    await Native(`DELETE FROM ${TABLE}`);
    await Native(ROWS);
  });

  after(() => AsOwner((owner) => owner.query(`DROP SCHEMA ${SCHEMA} CASCADE`)));

  for (const column of COLUMNS) {
    for (const ordering of ORDERINGS) {
      for (const { name, operand } of OPERANDS) {
        const selected = () =>
          Levels().filter((row) => row.key(column)[ordering](operand(row)));

        it(`reads, updates and deletes no row for ${column}.${ordering}(${name})`, async () => {
          expect({
            read: await selected().count().run(),
            updated: await selected().update({ note: "new" }).run(),
            deleted: await selected().delete().run(),
            left: await Notes(),
          }).to.deep.equal({
            read: 0,
            updated: 0,
            deleted: 0,
            left: ["old", "old", "old"],
          });
        });
      }
    }

    it(`selects no row for a range over ${column} with a null bound`, async () => {
      const inRange = (low: number | null, high: number | null) =>
        Levels().between(column, low, high).count().run();
      expect(await inRange(null, 10)).to.equal(0);
      expect(await inRange(0, null)).to.equal(0);
      expect(await inRange(null, null)).to.equal(0);
    });
  }

  for (const column of INTEGER_COLUMNS) {
    it(`negates an ordering of ${column} against null as it does for a numeric column`, async () => {
      for (const ordering of ORDERINGS) {
        const negated = (each: (typeof COLUMNS)[number]) =>
          Levels()
            .filter((row) => row.key(each)[ordering](null).not())
            .count()
            .run();
        expect(await negated(column)).to.equal(await negated("exact"));
      }
    });

    it(`still orders ${column} against a number`, async () => {
      const matching = (ordering: (typeof ORDERINGS)[number], bound: number) =>
        Levels()
          .filter((row) => row.key(column)[ordering](bound))
          .count()
          .run();
      expect(await matching("gt", 0.5)).to.equal(1);
      expect(await matching("ge", 1)).to.equal(1);
      expect(await matching("gt", 1)).to.equal(0);
      expect(await matching("lt", 1)).to.equal(1);
      expect(await matching("le", 1)).to.equal(2);
    });
  }
});
