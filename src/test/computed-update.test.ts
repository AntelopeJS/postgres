import { expect } from "chai";
import { type Query, ValueProxy } from "@antelopejs/interface-database";
import { Schema } from "@antelopejs/interface-database/schema";

interface Changes {
  websiteId?: string | null;
  score?: number | null;
  meta?: Record<string, number> | null;
  note?: string | null;
}

interface Trail extends Changes {
  _id: string;
  _instance?: string;
  active: boolean;
  seenAt: Date;
  tags: string[];
  count: number;
  patch: Changes;
}

interface Tables {
  trails: Trail;
}

const schema = new Schema<Tables>("computed_update", {
  trails: {
    fields: {
      websiteId: "string",
      score: "number",
      active: "boolean",
      seenAt: "date",
      meta: "object",
      tags: "string[]",
    },
    indexes: {},
  },
});
const table = schema.instance("tenant").table("trails");
const ID = "one";

function TrailOf(changes: Partial<Trail> = {}): Partial<Trail> {
  return {
    _id: ID,
    websiteId: "site-1",
    score: 3,
    active: true,
    seenAt: new Date("2026-01-02T03:04:05Z"),
    meta: { a: 1 },
    tags: ["x"],
    note: "kept",
    count: 7,
    ...changes,
  };
}

interface ComputedUpdate {
  document: string;
  update: () => Query<number>;
  changes: Partial<Trail>;
}

/** Each `changes` is what `@antelopejs/mongodb` 1.9.1 leaves on MongoDB 8.0.8 for the same update. */
const UPDATES: ComputedUpdate[] = [
  {
    document: "a constant naming one declared field",
    update: () => table.get(ID).update(() => ValueProxy.constant({ score: 9 })),
    changes: { score: 9 },
  },
  {
    document: "a constant naming one undeclared field",
    update: () =>
      table.get(ID).update(() => ValueProxy.constant({ note: "new" })),
    changes: { note: "new" },
  },
  {
    document: "the row merged with new values",
    update: () => table.get(ID).update((row) => row.merge({ score: 9 })),
    changes: { score: 9 },
  },
  {
    document: "a nested object, which replaces the stored one whole",
    update: () =>
      table.get(ID).update(() => ValueProxy.constant({ meta: { b: 2 } })),
    changes: { meta: { b: 2 } },
  },
  {
    document: "fields set to null",
    update: () =>
      table
        .get(ID)
        .update(() =>
          ValueProxy.constant({ websiteId: null, meta: null, note: null }),
        ),
    changes: { websiteId: null, meta: null, note: null },
  },
  {
    document: "fields set to undefined",
    update: () =>
      table.get(ID).update(() =>
        ValueProxy.constant({
          websiteId: undefined,
          meta: undefined,
          note: undefined,
        }),
      ),
    changes: { websiteId: null, meta: null, note: null },
  },
  {
    document: "the row merged with fields set to undefined",
    update: () =>
      table
        .get(ID)
        .update((row) => row.merge({ websiteId: undefined, note: undefined })),
    changes: { websiteId: null, note: null },
  },
  {
    document: "a document the row does not hold",
    update: () => table.get(ID).update((row) => row.key("patch")),
    changes: {},
  },
];

describe("update given a function that returns a computed document", () => {
  beforeEach(async () => {
    await table.delete().run();
  });

  for (const { document, update, changes } of UPDATES) {
    it(`changes only what the document names: ${document}`, async () => {
      await table.insert(TrailOf()).run();
      await update().run();
      expect(await table.get(ID).run()).to.deep.equal(
        TrailOf({ _instance: "tenant", ...changes }),
      );
    });
  }

  it("applies each selected row's own document and leaves the other rows alone", async () => {
    const first = TrailOf({ patch: { score: 9 } });
    const second = TrailOf({
      _id: "two",
      websiteId: "site-2",
      patch: { note: "new" },
    });
    const outside = TrailOf({ _id: "three", score: 4, patch: { score: 9 } });
    await table.insert([first, second, outside]).run();
    await table
      .filter((row) => row.key("score").eq(3))
      .update((row) => row.key("patch"))
      .run();
    expect(await table.orderBy("_id").run()).to.deep.equal([
      { ...first, _instance: "tenant", score: 9 },
      { ...outside, _instance: "tenant" },
      { ...second, _instance: "tenant", note: "new" },
    ]);
  });
});
