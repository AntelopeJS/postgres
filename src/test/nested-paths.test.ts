import { expect } from "chai";
import {
  IsDuplicateKeyError,
  type DuplicateKeyError,
  type Stream,
} from "@antelopejs/interface-database";
import type {
  Schema,
  SchemaDefinition,
} from "@antelopejs/interface-database/schema";

import { DefineSchema, Reset } from "./indexes-fixture";
import { ExplainText } from "./plan-cost";

interface Localized {
  fr: string;
  en: string;
}

interface Book {
  _id: string;
  title: Localized;
  _internal: { data: { title: Localized } };
  "title.fr"?: string;
  "_internal.data.title.fr"?: string;
}

interface Review {
  _id: string;
  bookTitle: string;
}

interface Event {
  _id: string;
  meta: { at: Date | null };
  "meta.at"?: Date;
}

interface Tables {
  books: Book;
  booksIndexed: Book;
  reviews: Review;
  events: Event;
}

type BookTable = "books" | "booksIndexed";

const SCHEMA_ID = "nested_paths";
const INSTANCE = "one";
const PLAN_OVER_INDEXES = ["seqscan", "bitmapscan", "sort"];

const BOOK_FIELDS = { title: { fr: "string", en: "string" } };

const DEFINITION: SchemaDefinition = {
  books: { fields: BOOK_FIELDS, indexes: {} },
  booksIndexed: {
    fields: BOOK_FIELDS,
    indexes: {
      titleFr: { fields: ["title.fr"], unique: true },
      internalTitleFr: { fields: ["_internal.data.title.fr"], unique: true },
    },
  },
  reviews: { fields: { bookTitle: "string" }, indexes: {} },
  events: {
    fields: { meta: { at: "date" } },
    indexes: { metaAt: { fields: ["meta.at"], unique: true } },
  },
};

const FRENCH = ["delta", "alpha", "echo", "charlie", "bravo"];
const ENGLISH = ["a", "b", "c", "d", "e"];

function MakeBook(fr: string, position: number): Book {
  const title = { fr, en: ENGLISH[position] };
  return { _id: `book-${position}`, title, _internal: { data: { title } } };
}

const BOOKS = FRENCH.map(MakeBook);
const BY_FRENCH = [...BOOKS]
  .sort((left, right) => left.title.fr.localeCompare(right.title.fr))
  .map((book) => book._id);

const REVIEWED = ["charlie", "alpha"];

const EVENT_TIMES = [3000, 1000, 2000];
const EVENTS: Event[] = EVENT_TIMES.map((time, n) => ({
  _id: `event-${n}`,
  meta: { at: new Date(time) },
}));

let schema: Schema<Tables>;

function Table<K extends keyof Tables>(table: K) {
  return schema.instance(INSTANCE).table(table);
}

async function Ids(stream: Stream<Book>): Promise<string[]> {
  return (await stream.run()).map((book) => book._id);
}

async function LookedUp(
  table: BookTable,
  otherKey: "title.fr" | "_internal.data.title.fr",
): Promise<(string | undefined)[]> {
  const reviews = await Table("reviews")
    .orderBy("_id")
    .lookup(Table(table), "bookTitle", otherKey)
    .run();
  return reviews.map((review) => review.bookTitle?._id);
}

async function InsertRejected(book: Book): Promise<DuplicateKeyError> {
  try {
    await Table("booksIndexed").insert(book).run();
  } catch (error) {
    if (IsDuplicateKeyError(error)) {
      return error;
    }
    throw error;
  }
  return expect.fail(`the insert of ${book._id} was not refused`);
}

/** Recreates the schema and seeds every table the suite reads. */
async function SeedTables(): Promise<void> {
  await Reset(SCHEMA_ID);
  schema = await DefineSchema<Tables>(SCHEMA_ID, DEFINITION, [INSTANCE]);
  await Table("books").insert(BOOKS).run();
  await Table("booksIndexed").insert(BOOKS).run();
  await Table("events").insert(EVENTS).run();
  await Table("reviews")
    .insert(REVIEWED.map((bookTitle, n) => ({ _id: `review-${n}`, bookTitle })))
    .run();
}

describe("dotted names read nested paths", () => {
  before(SeedTables);

  after(async () => {
    await schema.destroyInstance(INSTANCE).run();
  });

  it("orderBy sorts by a path below an undeclared key", async () => {
    expect(
      await Ids(Table("books").orderBy("_internal.data.title.fr")),
    ).to.deep.equal(BY_FRENCH);
  });

  it("between by a path below an undeclared key matches that path", async () => {
    expect(
      await Ids(
        Table("books")
          .between("_internal.data.title.fr", "bravo", "delta")
          .orderBy("_id"),
      ),
    ).to.deep.equal(["book-3", "book-4"]);
  });

  for (const table of ["books", "booksIndexed"] as const) {
    it(`lookup finds the ${table} row by a path below an undeclared key`, async () => {
      expect(await LookedUp(table, "_internal.data.title.fr")).to.deep.equal([
        "book-3",
        "book-1",
      ]);
    });
  }

  it("a unique index over a path refuses a second row with the same nested value", async () => {
    const declared = await InsertRejected({
      ...MakeBook("alpha", 9),
      _internal: { data: { title: { fr: "other", en: "x" } } },
    });
    expect(declared.index).to.equal("titleFr");
    const undeclared = await InsertRejected({
      ...MakeBook("other", 9),
      _internal: { data: { title: { fr: "alpha", en: "x" } } },
    });
    expect(undeclared.index).to.equal("internalTitleFr");
  });

  it("an index over a date below a declared field builds, refuses a duplicate, and the sort reads dates", async () => {
    const sorted = await Table("events").orderBy("meta.at").run();
    expect(sorted.map((event) => event._id)).to.deep.equal([
      "event-1",
      "event-2",
      "event-0",
    ]);
    let refused: unknown;
    try {
      await Table("events")
        .insert({ ...EVENTS[0], _id: "event-copy" })
        .run();
    } catch (error) {
      refused = error;
    }
    expect(IsDuplicateKeyError(refused) && refused.index).to.equal("metaAt");
  });

  it("an index over a date below a declared field holds a stored null as absent", async () => {
    const unset = ["event-null-0", "event-null-1"].map((_id) => ({
      _id,
      meta: { at: null },
    }));
    await Table("events").insert(unset).run();
    expect(
      await Table("events")
        .getAll(["event-null-0", "event-null-1"])
        .count()
        .run(),
    ).to.equal(2);
  });

  it("the index over a path serves a sort and a match by that path", async () => {
    const sorted = await ExplainText(
      Table("booksIndexed").orderBy("titleFr"),
      PLAN_OVER_INDEXES,
    );
    expect(sorted).to.match(/Index Scan using "?booksIndexed_titleFr"?/i);
    const matched = await ExplainText(
      Table("booksIndexed").getAll("charlie", "internalTitleFr"),
      PLAN_OVER_INDEXES,
    );
    expect(matched).to.match(
      /Index (Only )?Scan using "?booksIndexed_internalTitleFr"?/i,
    );
  });
});
