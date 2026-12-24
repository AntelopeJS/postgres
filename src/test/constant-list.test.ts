import { expect } from "chai";
import { ValueProxy } from "@antelopejs/interface-database";
import { Schema } from "@antelopejs/interface-database/schema";

type Scalar = string | number | boolean | Date;

interface Row {
  _id: string;
  text?: string | null;
  number?: number | null;
  boolean?: boolean | null;
  date?: Date | null;
}

type Field = "text" | "number" | "boolean" | "date";

const SCHEMA_ID = "constant_list";
const INSTANCE = "one";
const EPOCH = new Date(0);
const LATER = new Date(1_700_000_000_123);
const NULL_ROW = "null";
const MISSING_ROW = "missing";
/** More dates than the arguments PostgreSQL lets one function call take. */
const MANY = 150;

const VALUES: Record<Field, Scalar[]> = {
  text: ["", "a", "A", 'quo"te', "back\\slash", "NULL"],
  number: [0, 0.1, 5e-324, Number.MAX_SAFE_INTEGER, 1e21],
  boolean: [true, false],
  date: [EPOCH, LATER],
};
const FIELDS: Field[] = ["text", "number", "boolean", "date"];

const schema = new Schema<{ rows: Row }>(SCHEMA_ID, {
  rows: {
    fields: {
      text: "string",
      number: "number",
      boolean: "boolean",
      date: "date",
    },
    indexes: {},
  },
});

function Rows() {
  return schema.instance(INSTANCE).table("rows");
}

async function Answers(list: (Scalar | null)[], field: Field) {
  const answers = await Rows()
    .map((row) => ({
      id: row.key("_id"),
      found: ValueProxy.constant(list).includes(row.key(field)),
    }))
    .run();
  return new Map(answers.map(({ id, found }) => [id, found]));
}

async function FoundIn(list: Scalar[], field: Field): Promise<Scalar[]> {
  const answers = await Answers(list, field);
  return VALUES[field].filter((_, index) => answers.get(`${field}-${index}`));
}

describe("a constant list that includes a column", () => {
  before(async () => {
    await schema.createInstance(INSTANCE).run();
    const rows = FIELDS.flatMap((field) =>
      VALUES[field].map((value, index) => ({
        _id: `${field}-${index}`,
        [field]: value,
      })),
    );
    await Rows()
      .insert([
        ...rows,
        { _id: NULL_ROW, text: null, number: null, boolean: null, date: null },
        { _id: MISSING_ROW },
      ])
      .run();
  });

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
  });

  it("finds exactly the values of the list, for each type", async () => {
    expect(
      await FoundIn(["a", 'quo"te', "back\\slash", "NULL", "b"], "text"),
    ).to.deep.equal(["a", 'quo"te', "back\\slash", "NULL"]);
    expect(await FoundIn([-0, 5e-324, 2], "number")).to.deep.equal([0, 5e-324]);
    expect(
      await FoundIn([Number.MAX_SAFE_INTEGER, 1e21], "number"),
    ).to.deep.equal([Number.MAX_SAFE_INTEGER, 1e21]);
    expect(await FoundIn([false], "boolean")).to.deep.equal([false]);
    expect(await FoundIn([LATER, new Date(1)], "date")).to.deep.equal([LATER]);
  });

  it("finds a date in a list of more than a hundred", async () => {
    const dates = Array.from({ length: MANY }, (_, day) => new Date(day));
    expect(await FoundIn(dates, "date")).to.deep.equal([EPOCH]);
  });

  it("finds nothing in an empty list, nor a value of another type", async () => {
    for (const field of FIELDS) {
      expect(await FoundIn([], field), field).to.deep.equal([]);
    }
    expect(await FoundIn(["a", 0.1, EPOCH], "number")).to.deep.equal([0.1]);
    expect(await FoundIn([0, 1], "boolean")).to.deep.equal([]);
    expect(await FoundIn(["0.1"], "number")).to.deep.equal([]);
  });

  it("answers false, not null, for a null or missing value, and true where the list holds a null", async () => {
    for (const field of FIELDS) {
      const typed = await Answers(VALUES[field].slice(0, 1), field);
      const withNull = await Answers([VALUES[field][0], null], field);
      for (const id of [NULL_ROW, MISSING_ROW]) {
        expect(typed.get(id), `${field} ${id}`).to.equal(false);
        expect(withNull.get(id), `${field} ${id}`).to.equal(true);
      }
    }
  });
});
