import { expect } from "chai";
import type { Selection } from "@antelopejs/interface-database";
import {
  CROSS_INSTANCE,
  type InstanceId,
  Schema,
} from "@antelopejs/interface-database/schema";
import { StagedObject } from "@antelopejs/interface-database/common";

import { Overtake } from "./overtake";
import { Query } from "../connection";
import { BuildRoot } from "../implementations/database/selection";
import { DecodingContext } from "../implementations/database/context";
import { CompileSubquery } from "../implementations/database/subquery";
import { WriteTargetOf } from "../implementations/database/writes-shared";
import { CompileExpression } from "../implementations/database/expression";
import { CompileWrite, SplitWrite } from "../implementations/database/writes";
import { ExecuteAtomicWrite } from "../implementations/database/writes-atomic";
import {
  ApplyStages,
  CompileRelation,
} from "../implementations/database/pipeline";

interface RecordValue {
  _id?: string;
  revision?: string;
  value: string;
}

interface Tables {
  records: RecordValue;
  overflow: RecordValue;
}

const schema = new Schema<Tables>("atomic_contention", {
  records: { fields: { revision: "string", value: "string" }, indexes: {} },
  overflow: { fields: { value: "string" }, indexes: {} },
});
const table = schema.instance("tenant").table("records");
const ID = "record";

function Compile(query: StagedObject) {
  const context = new DecodingContext({
    expression: CompileExpression,
    subquery: CompileSubquery,
    relation: CompileRelation,
  });
  const root = BuildRoot(query.build(), context);
  const split = SplitWrite(root.rest);
  const relation = ApplyStages(root.relation, split.pipeline, context);
  if (!split.write) {
    throw new Error("expected a write");
  }
  return {
    sql: CompileWrite(WriteTargetOf(root, relation), split.write, context).sql,
    params: context.params.all(),
  };
}

async function Compete(query: StagedObject, winner?: StagedObject) {
  const change = Compile(
    winner ??
      table
        .filter((row) => row.key("revision").eq("old"))
        .update({ revision: "next", value: "writer-a" }),
  );
  const { sql, params } = Compile(query);
  return Overtake(change, async () =>
    winner
      ? ExecuteAtomicWrite(sql, params)
      : (await Query(sql, params)).rowCount,
  );
}

describe("a conditional update under contention", () => {
  beforeEach(async () => {
    await table.delete().run();
    await table
      .insert({
        _id: ID,
        revision: "old",
        value: "initial",
      })
      .run();
  });

  it("applies only one of two patches that match one revision", async () => {
    const result = await Compete(
      table
        .filter((row) => row.key("revision").eq("old"))
        .update({ revision: "next", value: "writer-b" }),
    );
    expect(result).to.equal(0);
    expect((await table.get(ID).run())?.value).to.equal("writer-a");
  });
});

type Records = Selection<RecordValue>;

interface SelectionCase {
  name: string;
  select: (rows: Records) => Records;
  unselected: string[];
}

function Old(rows: Records): Records {
  return rows.filter((row) => row.key("revision").eq("old"));
}

const SELECTIONS: SelectionCase[] = [
  { name: "filters", select: Old, unselected: [] },
  {
    name: "filters and an order",
    select: (rows) => Old(rows).orderBy("value"),
    unselected: [],
  },
  {
    name: "filters and a limit",
    select: (rows) => Old(rows).orderBy("value").slice(0, 2),
    unselected: ["c old 3"],
  },
  {
    name: "filters and an offset",
    select: (rows) => Old(rows).orderBy("value", "desc").slice(1),
    unselected: ["c old 3"],
  },
  {
    name: "a filter after a small limit",
    select: (rows) => Old(rows.orderBy("_id").slice(0, 2)),
    unselected: ["c old 3"],
  },
  {
    name: "a filter after a limit of over 100 rows",
    select: (rows) => Old(rows.orderBy("_id").slice(0, 150)),
    unselected: [],
  },
  {
    name: "a filter after an offset",
    select: (rows) => Old(rows.orderBy("_id", "desc").slice(1)),
    unselected: ["c old 3"],
  },
  {
    name: "a filter before two limits",
    select: (rows) => Old(rows).orderBy("_id").slice(0, 3).slice(0, 2),
    unselected: ["c old 3"],
  },
];

interface ScopeCase {
  scope: string;
  instance: InstanceId;
}

const ONE_INSTANCE: ScopeCase = { scope: "one instance", instance: "tenant" };
const SCOPES: ScopeCase[] = [
  ONE_INSTANCE,
  { scope: "every instance", instance: CROSS_INSTANCE },
];

const WRITTEN = "written";

interface WriteCase {
  verb: string;
  scopes: ScopeCase[];
  write: (rows: Records) => Promise<number>;
  written: (id: string) => string[];
}

const WRITES: WriteCase[] = [
  {
    verb: "delete",
    scopes: SCOPES,
    write: (rows) => rows.delete().run(),
    written: () => [],
  },
  {
    verb: "update",
    scopes: SCOPES,
    write: (rows) => rows.update({ value: WRITTEN }).run(),
    written: (id) => [`${id} old ${WRITTEN}`],
  },
  {
    verb: "update by a computed document",
    scopes: SCOPES,
    write: (rows) => rows.update((row) => row.merge({ value: WRITTEN })).run(),
    written: (id) => [`${id} old ${WRITTEN}`],
  },
  {
    verb: "replace",
    scopes: [ONE_INSTANCE],
    write: (rows) => rows.replace({ revision: "old", value: WRITTEN }).run(),
    written: (id) => [`${id} old ${WRITTEN}`],
  },
];

describe("a write that waits for a row another transaction changes", () => {
  const seeded = [
    { _id: "a", revision: "old", value: "1" },
    { _id: "b", revision: "old", value: "2" },
    { _id: "c", revision: "old", value: "3" },
  ];

  beforeEach(async () => {
    await table.delete().run();
    await table.insert(seeded).run();
  });

  async function Left(): Promise<string[]> {
    const rows = await table.orderBy("_id").run();
    return rows.map((row) => `${row._id} ${row.revision} ${row.value}`);
  }

  const CASES = WRITES.flatMap((write) =>
    write.scopes.flatMap((scope) =>
      SELECTIONS.map((selection) => ({ ...write, ...scope, ...selection })),
    ),
  );
  for (const each of CASES) {
    const { write, written, select, unselected, instance } = each;
    const title = `${each.verb} of ${each.name} in ${each.scope}`;
    const Write = () =>
      write(select(schema.instance(instance).table("records")));
    const others = seeded
      .filter(({ _id }) => _id !== "a" && !unselected.join().startsWith(_id))
      .flatMap(({ _id }) => written(_id));

    it(`leaves a row that left the selection: ${title}`, async () => {
      const change = Compile(table.get("a").update({ revision: "next" }));
      expect(await Overtake(change, Write)).to.equal(
        seeded.length - unselected.length - 1,
      );
      expect(await Left()).to.deep.equal([
        "a next 1",
        ...others,
        ...unselected,
      ]);
    });

    it(`writes a row that changed and is still selected: ${title}`, async () => {
      const change = Compile(table.get("a").update({ value: "0" }));
      expect(await Overtake(change, Write)).to.equal(
        seeded.length - unselected.length,
      );
      expect(await Left()).to.deep.equal([
        ...written("a"),
        ...others,
        ...unselected,
      ]);
    });
  }
});

describe("atomic mutations under contention", () => {
  beforeEach(async () => {
    await table.delete().run();
    await table
      .insert({
        _id: ID,
        revision: "old",
        value: "initial",
      })
      .run();
  });

  function Winner() {
    return table.atomicMutation(ID, {
      type: "update",
      revisionField: "revision",
      expectedRevision: "old",
      nextRevision: "next-a",
      patch: { value: "writer-a" },
    });
  }

  it("allows only one different patch for the same revision", async () => {
    const second = table.atomicMutation(ID, {
      type: "update",
      revisionField: "revision",
      expectedRevision: "old",
      nextRevision: "next-b",
      patch: { value: "writer-b" },
    });
    expect(await Compete(second, Winner())).to.equal("not-applied");
    const record = await table.get(ID).run();
    expect(record?.revision).to.equal("next-a");
    expect(record?.value).to.equal("writer-a");
  });

  it("does not delete a row whose revision changed while waiting", async () => {
    const second = table.atomicMutation(ID, {
      type: "delete",
      revisionField: "revision",
      expectedRevision: "old",
    });
    expect(await Compete(second, Winner())).to.equal("not-applied");
    expect((await table.get(ID).run())?.value).to.equal("writer-a");
  });

  it("rechecks scalar equality after a concurrent update", async () => {
    const second = table.atomicMutation(ID, {
      type: "deleteIfEqual",
      field: "value",
      expectedValue: "initial",
    });
    expect(await Compete(second, Winner())).to.equal("not-applied");
    expect((await table.get(ID).run())?.value).to.equal("writer-a");
  });

  it("allows only one bootstrap of a missing overflow revision", async () => {
    const overflow = schema.instance("tenant").table("overflow");
    await overflow.delete().run();
    await overflow.insert({ _id: ID, value: "initial" }).run();
    const request = {
      type: "update",
      revisionField: "revision",
      expectedRevision: { kind: "missing" },
      nextRevision: "next-a",
      patch: { value: "writer-a" },
    } as const;
    const first = overflow.atomicMutation(ID, request);
    const second = overflow.atomicMutation(ID, {
      ...request,
      nextRevision: "next-b",
      patch: { value: "writer-b" },
    });
    expect(await Compete(second, first)).to.equal("not-applied");
    expect((await overflow.get(ID).run())?.revision).to.equal("next-a");
    expect((await overflow.get(ID).run())?.value).to.equal("writer-a");
  });

  it("reports unknown when the committed response is lost without retrying", async () => {
    const statement = Compile(Winner());
    let calls = 0;
    const outcome = await ExecuteAtomicWrite(
      statement.sql,
      statement.params,
      async (sql, params) => {
        calls++;
        await Query(sql, params);
        throw new Error("acknowledgement lost");
      },
    );
    expect(outcome).to.equal("unknown");
    expect(calls).to.equal(1);
    expect((await table.get(ID).run())?.revision).to.equal("next-a");
  });
});
