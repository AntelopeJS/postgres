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

describe("legacy conditional writes under contention", () => {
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

  it("reproduces two different patches matching one stale revision", async () => {
    const result = await Compete(
      table
        .filter((row) => row.key("revision").eq("old"))
        .update({ revision: "next", value: "writer-b" }),
    );
    expect(result).to.equal(1);
    expect((await table.get(ID).run())?.value).to.equal("writer-b");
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
];

const SCOPES = {
  "one instance": "tenant",
  "every instance": CROSS_INSTANCE,
} satisfies Record<string, InstanceId>;

describe("a delete that waits for a row another transaction changes", () => {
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

  for (const [scope, instance] of Object.entries(SCOPES)) {
    for (const { name, select, unselected } of SELECTIONS) {
      const selected = seeded.length - unselected.length;
      const Delete = () =>
        select(schema.instance(instance).table("records")).delete().run();

      it(`keeps a row that left ${name} in ${scope}, and does not count it`, async () => {
        const change = Compile(table.get("a").update({ revision: "next" }));
        expect(await Overtake(change, Delete)).to.equal(selected - 1);
        expect(await Left()).to.deep.equal(["a next 1", ...unselected]);
      });

      it(`removes a row that changed and still meets ${name} in ${scope}`, async () => {
        const change = Compile(table.get("a").update({ value: "0" }));
        expect(await Overtake(change, Delete)).to.equal(selected);
        expect(await Left()).to.deep.equal(unselected);
      });
    }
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
