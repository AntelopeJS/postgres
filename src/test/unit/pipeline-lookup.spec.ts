import { expect } from "chai";
import { QueryStage } from "@antelopejs/interface-database/common";

import {
  Apply,
  ApplyRaw,
  DOCUMENT,
  FROM_TABLE,
  NewProfiles,
  Occurrences,
  OTHER_TABLE,
  Other,
  PROFILES_TABLE,
  ProductDocument,
  ProfilesRoot,
  ReadParamLedger,
  ROOT_ALIAS,
  CallerRoot,
  Root,
  Sql,
  TABLE,
} from "./pipeline-fixture";

/** The alias the looked-up query's own root claims, the left having already spent the root one. */
const RIGHT_ALIAS = "t1";

/** The alias the lateral becomes addressable at, which is the key's replacement value. */
const LATERAL_ALIAS = "t2";

const COLLECTED_ALIAS = "t2";
const COLLECTED_LATERAL_ALIAS = "t3";

const WRAP_ALIAS = "t1";
const WRAPPED_LATERAL_ALIAS = "t3";

const CHAINED_WRAP_ALIAS = "t3";
const CHAINED_LATERAL_ALIAS = "t5";

const FILTER_WRAP_ALIAS = "t3";

/** A plucked other query keeps its own root alias: the correlation goes under the projection. */
const PLUCKED_RIGHT_ALIAS = "t1";
const PLUCKED_WRAP_ALIAS = "t2";
const PLUCKED_LATERAL_ALIAS = "t3";

const SLICE_OFFSET = 0;
const SLICE_COUNT = 2;
const MINIMUM_AGE = 25;

const LATERAL = "LEFT JOIN LATERAL";
const ON_TRUE = "ON true";
const ONE_ROW = "LIMIT ((1)::bigint)";

/**
 * The document the profiles table materializes, at the given alias.
 *
 * Transcribed rather than derived, exactly as the fixture's people sibling is. It is the one shape
 * here whose declared field is jsonb-backed, so it carries a container member beside the stripped
 * scalars.
 */
function ProfileDocument(alias: string): string {
  return (
    `(jsonb_strip_nulls(jsonb_build_object('_id', "${alias}"."_id",` +
    ` '_instance', NULLIF("${alias}"."_instance", ''),` +
    ` 'name', "${alias}"."name"))` +
    ` || (CASE WHEN "${alias}"."skills" IS NULL THEN '{}'::jsonb` +
    ` ELSE jsonb_build_object('skills', "${alias}"."skills") END)` +
    ` || COALESCE("${alias}"."_extra", '{}'::jsonb))`
  );
}

function RightInstance(alias: string): string {
  return `("${alias}"."_instance" = ($1::text))`;
}

const RIGHT_INSTANCE = RightInstance(RIGHT_ALIAS);

const MATCHING_NAME = `("${RIGHT_ALIAS}"."name" = "${ROOT_ALIAS}"."name")`;

const MEMBER_NAME = `("${ROOT_ALIAS}"."skills" @> to_jsonb("${RIGHT_ALIAS}"."name"))`;

const LISTED_NAME =
  `("${RIGHT_ALIAS}"."name" = ANY (ARRAY(SELECT jsonb_array_elements_text(` +
  `CASE WHEN jsonb_typeof("${ROOT_ALIAS}"."skills") = 'array'` +
  ` THEN "${ROOT_ALIAS}"."skills"` +
  ` ELSE jsonb_build_array("${ROOT_ALIAS}"."skills") END))))`;

const MEMBER_PRICE = `("${ROOT_ALIAS}"."skills" @> to_jsonb("${RIGHT_ALIAS}"."price"))`;

const ONE_PRODUCT =
  `(SELECT ${ProductDocument(RIGHT_ALIAS)} AS "value"` +
  ` FROM ${OTHER_TABLE} AS "${RIGHT_ALIAS}"` +
  ` WHERE ${RIGHT_INSTANCE} AND ${MATCHING_NAME} ${ONE_ROW})`;

const MATCHED_PRODUCTS =
  `(SELECT ${ProductDocument(RIGHT_ALIAS)} AS "value"` +
  ` FROM ${OTHER_TABLE} AS "${RIGHT_ALIAS}"` +
  ` WHERE ${RIGHT_INSTANCE} AND ${LISTED_NAME} AND ${MEMBER_NAME})`;

const MEMBER_LOCAL_NAME = `("${RIGHT_ALIAS}"."skills" @> to_jsonb("${ROOT_ALIAS}"."name"))`;

const ONE_PROFILE_BY_MEMBER =
  `(SELECT ${ProfileDocument(RIGHT_ALIAS)} AS "value"` +
  ` FROM ${PROFILES_TABLE} AS "${RIGHT_ALIAS}"` +
  ` WHERE ${RIGHT_INSTANCE} AND ${MEMBER_LOCAL_NAME} ${ONE_ROW})`;

const ALL_PRODUCTS =
  `(SELECT COALESCE(jsonb_agg("${COLLECTED_ALIAS}"."value"), '[]'::jsonb) AS "value"` +
  ` FROM ${MATCHED_PRODUCTS} AS "${COLLECTED_ALIAS}")`;

function Member(key: string, lateral: string): string {
  return `jsonb_build_object('${key}', "${lateral}"."value")`;
}

/** The bare merge a left document whose type carries a shape is replaced through. */
function Merged(document: string, key: string, lateral: string): string {
  return `(${document} || ${Member(key, lateral)})`;
}

function ScalarLookup() {
  return Root().lookup(Other(), "name", "name");
}

/**
 * A lookup whose local key has no declared type, which is the only case the form cannot be read off.
 *
 * `meta` is declared as the bottom json type, so a `map` onto it leaves an opaque projection and
 * every key of it is opaque too — which is also why a left document with no shape can no longer
 * reach the merge.
 */
function OpaqueLookup() {
  return Root()
    .map((doc) => doc.key("meta"))
    .lookup(Other(), "name", "name");
}

/**
 * The case the refusal exists for: `nickname` is a key of the caller's interface and not of the
 * schema, which is an independent declaration, so it reaches this compiler bottom-typed.
 */
function UndeclaredLookup() {
  return CallerRoot().lookup(Other(), "nickname", "name");
}

function ArrayLookup() {
  return ProfilesRoot().lookup(Other(), "skills", "name");
}

/** The mirror of {@link ArrayLookup}: a scalar local key against a list on the other side. */
function ArrayOtherLookup() {
  return Root().lookup(ProfilesRoot(), "name", "skills");
}

function LookupOnGet() {
  return Root().get("k1").lookup(Other(), "name", "name");
}

function ChainedLookup() {
  return ScalarLookup().lookup(Other(), "age", "name");
}

function SlicedLookup() {
  return Root()
    .slice(SLICE_OFFSET, SLICE_COUNT)
    .lookup(Other(), "name", "name");
}

function MappedLookup() {
  return Root()
    .map((doc) => ({ label: doc.key("name") }))
    .lookup(Other(), "label", "name");
}

function FilteredLookup() {
  return ScalarLookup().filter((doc) => doc.key("age").gt(MINIMUM_AGE));
}

/**
 * The shape a caller reaches for to carry fewer columns back, and the one `interface-data-api`
 * builds for every relation column that names the fields it wants.
 */
function PluckedLookup() {
  return Root().lookup(Other().pluck("name", "price"), "name", "name");
}

/**
 * The same, with the other key left out of the projection entirely: the typed builder refuses it,
 * so it is the stage an untyped caller sends.
 */
function PluckedWithoutKeyLookup() {
  return [
    QueryStage(
      "lookup",
      { localKey: "name", otherKey: "name" },
      Other().pluck("price"),
    ),
  ];
}

/** A plucked other query whose rows were already chosen, which the correlation may not pass. */
function SlicedPluckedLookup() {
  return Root().lookup(
    Other().slice(SLICE_OFFSET, SLICE_COUNT).pluck("name"),
    "name",
    "name",
  );
}

describe("the lookup stage", () => {
  it("replaces the local key from a one-row lateral over the other query", () => {
    expect(Sql(ScalarLookup())).to.equal(
      `SELECT ${Merged(DOCUMENT, "name", LATERAL_ALIAS)}` +
        ` AS "value" ${FROM_TABLE}` +
        ` ${LATERAL} ${ONE_PRODUCT} AS "${LATERAL_ALIAS}" ${ON_TRUE}`,
    );
  });

  it("carries the other query's own instance predicate into the lateral", () => {
    const { relation, context } = Apply(ScalarLookup());
    expect(relation.joins[0].from).to.contain(RIGHT_INSTANCE);
    expect(context.params.all()).to.deep.equal([""]);
  });

  it("bounds the lateral to one row, so it cannot multiply the left", () => {
    const { relation } = Apply(ScalarLookup());
    expect(relation.joins.map((join) => join.kind)).to.deep.equal([LATERAL]);
    expect(relation.joins[0].on).to.equal("true");
    expect(relation.joins[0].from).to.contain(ONE_ROW);
  });

  it("correlates two declared text keys with no cast on either side", () => {
    const { relation } = Apply(ScalarLookup());
    const from = relation.joins[0].from;
    expect(from).to.contain(MATCHING_NAME);
    expect(from).to.not.contain("to_jsonb");
    expect(from).to.not.contain("#>>");
  });

  it("reads the other query directly rather than as a correlated subquery", () => {
    expect(Apply(ScalarLookup()).subqueries).to.equal(0);
  });

  it("merges unguarded, spelling the document exactly once", () => {
    const sql = Sql(ScalarLookup());
    expect(sql).to.not.contain("jsonb_typeof");
    expect(Occurrences(sql, DOCUMENT)).to.equal(1);
  });

  it("types the replaced key as the document the lateral answers with", () => {
    const { relation } = Apply(ScalarLookup());
    const projected = relation.projection?.type;
    expect(projected?.kind).to.equal("json");
    expect(projected).to.have.nested.property("keys.name.kind", "json");
    expect(projected).to.have.nested.property("keys.age.kind", "float");
  });
});

describe("a lookup whose local key has no declared type", () => {
  it("refuses, naming the key and both forms", () => {
    expect(() => Sql(OpaqueLookup())).to.throw(/'name'.*array.*one row/);
  });

  it("refuses a key the table does not declare, which is where the array was lost", () => {
    expect(() => Sql(UndeclaredLookup())).to.throw(/'nickname'/);
  });
});

describe("a lookup on a local key declared as an array", () => {
  it("aggregates the lateral instead of bounding it to one row", () => {
    expect(Sql(ArrayLookup(), NewProfiles())).to.equal(
      `SELECT ${Merged(ProfileDocument(ROOT_ALIAS), "skills", COLLECTED_LATERAL_ALIAS)}` +
        ` AS "value" FROM ${PROFILES_TABLE} AS "${ROOT_ALIAS}"` +
        ` ${LATERAL} ${ALL_PRODUCTS} AS "${COLLECTED_LATERAL_ALIAS}" ${ON_TRUE}`,
    );
  });

  it("correlates by membership rather than by equality, and takes no bound", () => {
    const { relation } = Apply(ArrayLookup(), NewProfiles());
    expect(relation.joins[0].from).to.contain(MEMBER_NAME);
    expect(relation.joins[0].from).to.not.contain("LIMIT");
  });

  it("correlates a number column by membership alone", () => {
    const lookup = ProfilesRoot().lookup(Other(), "skills", "price");
    const { relation } = Apply(lookup, NewProfiles());
    expect(relation.joins[0].from).to.contain(
      ` WHERE ${RIGHT_INSTANCE} AND ${MEMBER_PRICE})`,
    );
  });

  it("types the replaced key as an array of the documents it collected", () => {
    const { relation } = Apply(ArrayLookup(), NewProfiles());
    expect(relation.projection?.type).to.have.nested.property(
      "keys.skills.kind",
      "array",
    );
    expect(relation.projection?.type).to.have.nested.property(
      "keys.skills.elem.kind",
      "json",
    );
  });
});

describe("a lookup whose other key is declared as an array", () => {
  it("correlates by membership on the other side, not by equality", () => {
    expect(Sql(ArrayOtherLookup())).to.equal(
      `SELECT ${Merged(DOCUMENT, "name", LATERAL_ALIAS)}` +
        ` AS "value" ${FROM_TABLE}` +
        ` ${LATERAL} ${ONE_PROFILE_BY_MEMBER} AS "${LATERAL_ALIAS}" ${ON_TRUE}`,
    );
  });

  it("wraps the containment in no case, which a gin index cannot see through", () => {
    const { relation } = Apply(ArrayOtherLookup());
    const predicate = relation.joins[0].from.split(" WHERE ")[1];
    expect(predicate).to.contain(MEMBER_LOCAL_NAME);
    expect(predicate).to.not.contain("CASE");
  });

  it("keeps the one-row bound, a scalar key still naming one row", () => {
    const { relation } = Apply(ArrayOtherLookup());
    expect(relation.joins[0].from).to.contain(ONE_ROW);
  });

  it("references every parameter it binds, and binds every one it references", () => {
    const ledger = ReadParamLedger(Apply(ArrayOtherLookup()));
    expect(ledger.referenced).to.deep.equal(ledger.bound);
  });
});

describe("a lookup over a relation that has already chosen its rows", () => {
  it("keeps a single-row selection single, and keeps what it answers when absent", () => {
    const { relation } = Apply(LookupOnGet());
    expect(relation.single).to.equal(true);
    expect(relation.absent).to.equal(undefined);
    expect(relation.from).to.equal(TABLE);
    expect(relation.alias).to.equal(ROOT_ALIAS);
  });

  it("does not wrap a relation whose row bounds are already decided", () => {
    const { relation } = Apply(SlicedLookup());
    expect(relation.from).to.equal(TABLE);
    expect(relation.alias).to.equal(ROOT_ALIAS);
    expect(relation.limit).to.not.equal(undefined);
    expect(relation.joins.map((join) => join.alias)).to.deep.equal([
      LATERAL_ALIAS,
    ]);
  });

  it("wraps a relation a map already projected, and reads its value column", () => {
    const { relation } = Apply(MappedLookup());
    expect(relation.alias).to.equal(WRAP_ALIAS);
    expect(relation.joins[0].from).to.contain(
      `"${WRAP_ALIAS}"."value" -> 'label'`,
    );
    expect(relation.joins.map((join) => join.alias)).to.deep.equal([
      WRAPPED_LATERAL_ALIAS,
    ]);
  });

  it("chains, wrapping once between the two and reading the first's value column", () => {
    const sql = Sql(ChainedLookup());
    const { relation } = Apply(ChainedLookup());
    expect(relation.alias).to.equal(CHAINED_WRAP_ALIAS);
    expect(Occurrences(sql, `AS "${CHAINED_WRAP_ALIAS}"`)).to.equal(1);
    expect(Occurrences(sql, LATERAL)).to.equal(2);
    expect(relation.joins.map((join) => join.alias)).to.deep.equal([
      CHAINED_LATERAL_ALIAS,
    ]);
    expect(relation.joins[0].from).to.contain(
      `"${CHAINED_WRAP_ALIAS}"."value"`,
    );
  });

  it("is wrapped by a filter behind it, which then reads a plain column", () => {
    const { relation } = Apply(FilteredLookup());
    expect(relation.alias).to.equal(FILTER_WRAP_ALIAS);
    expect(relation.joins).to.deep.equal([]);
    expect(relation.where[0]).to.contain(
      `"${FILTER_WRAP_ALIAS}"."value" -> 'age'`,
    );
    expect(relation.where[0]).to.not.contain(LATERAL);
  });
});

describe("a lookup whose other query only plucked its columns", () => {
  it("correlates on the column the projection renamed, not on the document it built", () => {
    const from = Apply(PluckedLookup()).relation.joins[0].from;
    expect(from).to.contain(MATCHING_NAME);
    expect(from).to.not.contain("-> 'name'");
  });

  it("keeps the other table's own alias, the correlation running under the projection", () => {
    const { relation } = Apply(PluckedLookup());
    expect(relation.joins[0].from).to.contain(
      `${OTHER_TABLE} AS "${PLUCKED_RIGHT_ALIAS}"`,
    );
    expect(relation.joins.map((join) => join.alias)).to.deep.equal([
      PLUCKED_LATERAL_ALIAS,
    ]);
  });

  it("answers the plucked document rather than the whole row", () => {
    const sql = Sql(PluckedLookup());
    expect(sql).to.contain("'name'");
    expect(sql).to.contain("'price'");
    expect(sql).to.not.contain(ProductDocument(PLUCKED_RIGHT_ALIAS));
  });

  it("still matches when the other key is not among the plucked fields", () => {
    const from = ApplyRaw(PluckedWithoutKeyLookup()).relation.joins[0].from;
    expect(from).to.contain(MATCHING_NAME);
  });

  it("leaves the correlation above a projection whose rows were already chosen", () => {
    const from = Apply(SlicedPluckedLookup()).relation.joins[0].from;
    expect(from).to.contain(`"${PLUCKED_WRAP_ALIAS}"."value" -> 'name'`);
  });

  it("references every parameter it binds, and binds every one it references", () => {
    const ledger = ReadParamLedger(Apply(PluckedLookup()));
    expect(ledger.referenced).to.deep.equal(ledger.bound);
  });
});

describe("the lookup stage's parameter ledger", () => {
  it("references every parameter it binds, and binds every one it references", () => {
    const ledger = ReadParamLedger(Apply(ChainedLookup()));
    expect(ledger.referenced).to.deep.equal(ledger.bound);
  });
});
