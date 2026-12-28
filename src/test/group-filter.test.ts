import { expect } from "chai";
import type { Query, Stream } from "@antelopejs/interface-database";
import {
  Schema,
  type SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { WaitForIndexes } from "../implementations/database/schema";

interface Visit {
  _id: string;
  city: City;
  value?: number;
  ok?: boolean;
  kind?: string;
  at?: Date;
}

interface Tables {
  visits: Visit;
}

const SCHEMA_ID = "group_filter";
const INSTANCE = "one";
const CITIES = ["liege", "namur", "ghent"] as const;

type City = (typeof CITIES)[number];

const DEFINITION: SchemaDefinition = {
  visits: {
    fields: {
      city: "string",
      value: "number",
      ok: "boolean",
      kind: "string",
      at: "date",
    },
    indexes: { city: {} },
  },
};

const EARLY = new Date("2026-01-01T00:00:00.000Z");
const LATE = new Date("2026-01-03T00:00:00.000Z");

const VISITS: Visit[] = [
  { _id: "1", city: "liege", value: 10, ok: true, kind: "x", at: LATE },
  { _id: "2", city: "liege", value: 20, ok: false, kind: "y" },
  { _id: "3", city: "liege", value: 20, ok: true, kind: "y", at: EARLY },
  { _id: "4", city: "liege", ok: true, kind: "y" },
  { _id: "5", city: "namur", value: 0, ok: false, kind: "x" },
  { _id: "6", city: "namur", value: 7, ok: false, kind: "y" },
  { _id: "7", city: "ghent", value: 5, kind: "x" },
  { _id: "8", city: "ghent", value: 20, ok: true, kind: "x", at: LATE },
];

type Item = string | number | undefined;

type Answer = Item | Date | null | Item[];

interface Chain {
  name: string;
  build: (rows: Stream<Visit>) => Query<Answer>;
  answers: Record<City, Answer>;
}

const CHAINS: Chain[] = [
  {
    name: "count",
    build: (rows) => rows.filter((row) => row.key("ok")).count(),
    answers: { liege: 3, namur: 0, ghent: 1 },
  },
  {
    name: "count of a field's distinct values",
    build: (rows) => rows.filter((row) => row.key("ok")).count("kind"),
    answers: { liege: 2, namur: 0, ghent: 1 },
  },
  {
    name: "sum",
    build: (rows) => rows.filter((row) => row.key("ok")).sum("value"),
    answers: { liege: 30, namur: 0, ghent: 20 },
  },
  {
    name: "avg",
    build: (rows) => rows.filter((row) => row.key("ok")).avg("value"),
    answers: { liege: 15, namur: null, ghent: 20 },
  },
  {
    name: "min",
    build: (rows) => rows.filter((row) => row.key("ok")).min("at"),
    answers: { liege: EARLY, namur: null, ghent: LATE },
  },
  {
    name: "max",
    build: (rows) => rows.filter((row) => row.key("ok").not()).max("value"),
    answers: { liege: 20, namur: 7, ghent: 5 },
  },
  {
    name: "distinct",
    build: (rows) => rows.filter((row) => row.key("ok")).distinct("kind"),
    answers: { liege: ["x", "y"], namur: [], ghent: ["x"] },
  },
  {
    name: "the sum of a distinct",
    build: (rows) =>
      rows
        .filter((row) => row.key("kind").eq("y"))
        .distinct("value")
        .sum(),
    answers: { liege: 20, namur: 7, ghent: 0 },
  },
  {
    name: "map",
    build: (rows) =>
      rows.filter((row) => row.key("ok")).map((row) => row.key("_id")),
    answers: { liege: ["1", "3", "4"], namur: [], ghent: ["8"] },
  },
  {
    name: "the count of a map that binds a value",
    build: (rows) =>
      rows
        .filter((row) => row.key("ok"))
        .map((row) => row.key("value").default(1))
        .count(),
    answers: { liege: 3, namur: 0, ghent: 1 },
  },
  {
    name: "sum, after a map that binds a value",
    build: (rows) =>
      rows
        .map((row) => ({
          kind: row.key("kind"),
          value: row.key("value").default(3),
        }))
        .filter((row) => row.key("kind").eq("y"))
        .sum("value"),
    answers: { liege: 43, namur: 7, ghent: 0 },
  },
  {
    name: "map, between two maps",
    build: (rows) =>
      rows
        .map((row) => row.key("value").default(3))
        .filter((value) => value.gt(6))
        .map((value) => value.add(1)),
    answers: { liege: [11, 21, 21], namur: [8], ghent: [21] },
  },
  {
    name: "an or, then a second filter",
    build: (rows) =>
      rows
        .filter((row) => row.key("kind").eq("x").or(row.key("value").eq(20)))
        .filter((row) => row.key("value").lt(15))
        .map((row) => row.key("_id")),
    answers: { liege: ["1"], namur: ["5"], ghent: ["7"] },
  },
  {
    name: "a filter, then an or",
    build: (rows) =>
      rows
        .filter((row) => row.key("value").lt(15))
        .filter((row) => row.key("kind").eq("x").or(row.key("value").eq(20)))
        .count(),
    answers: { liege: 1, namur: 1, ghent: 1 },
  },
  {
    name: "the count of a map of distinct values, two of which map to one",
    build: (rows) =>
      rows
        .distinct("kind")
        .map((kind) => kind.eq("z"))
        .count(),
    answers: { liege: 2, namur: 2, ghent: 1 },
  },
  {
    name: "the sum of a map of distinct values, two of which map to one",
    build: (rows) =>
      rows
        .distinct("value")
        .map((value) => value.mod(10).add(1))
        .sum(),
    answers: { liege: 2, namur: 9, ghent: 7 },
  },
  {
    name: "the sum of a field over distinct documents, two of which hold one value",
    build: (rows) =>
      rows
        .map((row) => ({
          pair: { ok: row.key("ok"), value: row.key("value") },
        }))
        .distinct("pair")
        .sum("value"),
    answers: { liege: 50, namur: 7, ghent: 25 },
  },
  {
    name: "a map of distinct values, two of which map to one",
    build: (rows) => rows.distinct("kind").map((kind) => kind.strlen()),
    answers: { liege: [1, 1], namur: [1, 1], ghent: [1] },
  },
  {
    name: "the sum of a filter, a distinct, then a map",
    build: (rows) =>
      rows
        .filter((row) => row.key("value").gt(5))
        .distinct("value")
        .map((value) => value.mod(10).add(1))
        .sum(),
    answers: { liege: 2, namur: 8, ghent: 1 },
  },
  {
    name: "the sum of what a second distinct left of a map",
    build: (rows) =>
      rows
        .distinct("value")
        .map((value) => ({ rest: value.mod(10) }))
        .distinct("rest")
        .map((rest) => rest.mod(5).add(1))
        .sum(),
    answers: { liege: 1, namur: 4, ghent: 2 },
  },
];

let schema: Schema<Tables>;

function Visits() {
  return schema.instance(INSTANCE).table("visits");
}

function SortedList(answer: Answer): Answer {
  return Array.isArray(answer)
    ? answer.sort((a, b) => String(a).localeCompare(String(b)))
    : answer;
}

describe("a filter on the rows of a group", () => {
  before(async () => {
    schema = new Schema<Tables>(SCHEMA_ID, DEFINITION);
    await WaitForIndexes(SCHEMA_ID);
    await schema.createInstance(INSTANCE).run();
    await Visits().insert(VISITS).run();
  });

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
  });

  for (const { name, build, answers } of CHAINS) {
    it(`answers ${name} as the same filter outside the group does`, async () => {
      const groups = await Visits()
        .group("city", (rows, city) => ({ city, answer: build(rows) }))
        .run();
      const outside = await Promise.all(
        CITIES.map(async (city) => {
          const rows = Visits().filter((row) => row.key("city").eq(city));
          return [city, SortedList(await build(rows).run())];
        }),
      );
      expect(
        Object.fromEntries(
          groups.map(({ city, answer }) => [city, SortedList(answer)]),
        ),
      ).to.deep.equal(answers);
      expect(Object.fromEntries(outside)).to.deep.equal(answers);
    });
  }

  it("keeps the values of several filters of one mapper apart", async () => {
    const groups = await Visits()
      .filter((row) => row.key("city").ne("ghent"))
      .group("city", (rows, city) => ({
        city,
        twenties: rows.filter((row) => row.key("value").eq(20)).count(),
        all: rows.count(),
        sevens: rows.filter((row) => row.key("value").eq(7)).sum("value"),
        own: rows.filter(() => city.eq("liege")).count(),
      }))
      .run();
    expect(groups).to.have.deep.members([
      { city: "liege", twenties: 2, all: 4, sevens: 0, own: 4 },
      { city: "namur", twenties: 0, all: 2, sevens: 7, own: 0 },
    ]);
  });

  it("collects the rows of a mapped record that a filter keeps", async () => {
    const groups = await Visits()
      .map((row) => ({ city: row.key("city"), id: row.key("_id") }))
      .group("city", (rows, city) => ({
        city,
        rows: rows.filter((row) => row.key("id").gt("7")),
      }))
      .run();
    expect(groups).to.have.deep.members([
      { city: "liege", rows: [] },
      { city: "namur", rows: [] },
      { city: "ghent", rows: [{ city: "ghent", id: "8" }] },
    ]);
  });
});
