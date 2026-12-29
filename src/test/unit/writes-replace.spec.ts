import { expect } from "chai";

import {
  AssertedIdentity,
  CrossInstanceRoot,
  EVERY_ROW_CONDITIONS,
  expectBalancedLedger,
  NOTES_TABLE,
  NotesRoot,
  Root,
  CallerRoot,
  WrittenSql as Sql,
  Write,
  type WriteDocument,
  type Written,
} from "./pipeline-fixture";
import { KEY, NICKNAME, Updates } from "./writes-update-fixture";

const EMPTY_EXTRA = `"_extra" = '{}'::jsonb`;

/** Every declared column of the people table, stated the way a silent payload states it. */
const SILENT_COLUMNS =
  '"name" = NULL, "age" = NULL, "isActive" = NULL, "joined" = NULL, "meta" = NULL';

const NAME = "a";

function Replace(document: WriteDocument): Written {
  return Write(CallerRoot().get(KEY).replace(document));
}

describe("the replace statement", () => {
  it("names every declared column, and nulls the ones the payload was silent about", () => {
    expect(Sql(Replace({ name: NAME }))).to.equal(
      Updates(
        '"name" = ($3::text), "age" = NULL, "isActive" = NULL,' +
          ` "joined" = NULL, "meta" = NULL, ${EMPTY_EXTRA}`,
      ),
    );
  });

  it("assigns the overflow document rather than merging into the row's own", () => {
    const written = Replace({ nickname: NICKNAME });
    expect(Sql(written)).to.equal(
      Updates(
        `${SILENT_COLUMNS}, "_extra" =` +
          " jsonb_build_object('nickname', to_jsonb(($3::text)))",
      ),
    );
  });

  it("empties the row for a payload with nothing in it rather than refusing one", () => {
    expect(Sql(Replace({}))).to.equal(
      Updates(`${SILENT_COLUMNS}, ${EMPTY_EXTRA}`),
    );
  });

  it("states a field named as undefined exactly as it states one never mentioned", () => {
    expect(Sql(Replace({ name: undefined }))).to.equal(Sql(Replace({})));
  });

  it("drops an undeclared key named as undefined, having nothing to subtract from", () => {
    expect(Sql(Replace({ nickname: undefined }))).to.equal(Sql(Replace({})));
  });

  it("names a declared field by its column rather than by its field name", () => {
    const written = Write(NotesRoot().replace({ summary: "s" }));
    expect(Sql(written)).to.contain(
      `UPDATE ${NOTES_TABLE} AS "t0" SET "summ" = ($2::text), ${EMPTY_EXTRA} WHERE`,
    );
    expect(Sql(written)).to.not.contain("summary");
  });

  it("replaces every row the pipeline selected rather than only the first", () => {
    const written = Write(Root().replace({ name: NAME }));
    expect(Sql(written)).to.equal(
      Updates(
        `"name" = ($2::text), "age" = NULL, "isActive" = NULL,` +
          ` "joined" = NULL, "meta" = NULL, ${EMPTY_EXTRA}`,
        undefined,
        EVERY_ROW_CONDITIONS,
      ),
    );
  });

  it("answers a count rather than a list of keys", () => {
    expect(Replace({ name: NAME }).statement.ids).to.equal(undefined);
  });
});

describe("the replace statement's asserted identity", () => {
  it("narrows the target to the row the payload's key names, assigning nothing", () => {
    const written = Replace({ _id: KEY, name: NAME });
    expect(Sql(written)).to.equal(
      Updates(
        `"name" = ($4::text), "age" = NULL, "isActive" = NULL,` +
          ` "joined" = NULL, "meta" = NULL, ${EMPTY_EXTRA}`,
        AssertedIdentity("$3"),
      ),
    );
  });

  it("empties the row for a payload that names only the key, rather than writing _id as a field to write", () => {
    expect(Sql(Replace({ _id: KEY }))).to.equal(
      Updates(`${SILENT_COLUMNS}, ${EMPTY_EXTRA}`, AssertedIdentity("$3")),
    );
  });

  it("asserts nothing for a key the payload only names", () => {
    expect(Sql(Replace({ _id: undefined }))).to.equal(Sql(Replace({})));
  });

  it("refuses a key asserted over a selection of many rows, where narrowing it silently reaches at most one", () => {
    const keyed = { _id: KEY, name: NAME };
    expect(() => Write(Root().replace(keyed))).to.throw(
      "The 'replace' stage was given a payload naming '_id' over a selection of many rows: address the row with get(_id) first, or leave '_id' out of the payload",
    );
  });

  it("asserts nothing for a key the payload set to null, where an asserted null matches no row", () => {
    expect(Sql(Replace({ _id: null, name: NAME }))).to.equal(
      Sql(Replace({ name: NAME })),
    );
  });
});

describe("the replace statement's refusals", () => {
  it("refuses to write across every instance at once, naming the stage", () => {
    expect(() => Write(CrossInstanceRoot().replace({ name: NAME }))).to.throw(
      "The 'replace' stage cannot write under CROSS_INSTANCE: name the instance the rows belong to, or omit the instance id for the default one",
    );
  });

  it("refuses the overflow column, naming it", () => {
    expect(() => Replace({ _extra: {} })).to.throw(
      "Payload key '_extra' is a column this adapter owns and no payload may write it",
    );
  });
});

describe("the replace statement's parameter ledger", () => {
  it("references every parameter it binds, and binds every one it references", () => {
    expectBalancedLedger([
      Replace({ name: NAME }),
      Replace({}),
      Replace({ nickname: NICKNAME }),
      Replace({ name: NAME, nickname: NICKNAME }),
      Replace({ _id: KEY, name: NAME }),
      Replace({ _id: KEY }),
      Write(Root().replace({ name: NAME })),
    ]);
  });
});
