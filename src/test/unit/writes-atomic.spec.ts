import { expect } from "chai";
import { DatabaseError } from "pg";

import {
  CrossInstanceRoot,
  Root,
  Write,
  CallerRoot,
  WrittenSql,
} from "./pipeline-fixture";
import { ExecuteAtomicWrite } from "../../implementations/database/writes-atomic";

const UPDATE = {
  type: "update",
  revisionField: "name",
  expectedRevision: "old",
  nextRevision: "new",
  patch: { age: 29 },
} as const;

describe("the atomic mutation statement", () => {
  it("puts identity, instance and revision directly on the target row", () => {
    const write = Write(Root().atomicMutation("one", UPDATE));
    const sql = WrittenSql(write);
    expect(sql).to.include(
      'WHERE "t0"."_instance" = ($1::text) AND "t0"."_id" = ($2::text) AND "t0"."name" = ($3::text)',
    );
    expect(sql).to.include('RETURNING "t0"."_id"');
    expect(sql).not.to.include("SELECT");
    expect(sql).not.to.include("ON CONFLICT");
    expect(write.context.params.all()).to.deep.equal([
      "",
      "one",
      "old",
      29,
      "new",
    ]);
  });

  it("refuses cross-instance and reserved-column changes", () => {
    expect(() => CrossInstanceRoot().atomicMutation("one", UPDATE)).to.throw();
    expect(() =>
      Write(
        CallerRoot().atomicMutation("one", {
          ...UPDATE,
          patch: { _instance: "other" },
        }),
      ),
    ).to.throw();
    expect(() =>
      Write(
        CallerRoot().atomicMutation("one", {
          ...UPDATE,
          patch: { _extra: {} },
        }),
      ),
    ).to.throw();
  });
});

describe("atomic mutation acknowledgement loss", () => {
  it("throws a definitive PostgreSQL error response", async () => {
    const error = new DatabaseError("constraint violation", 0, "error");
    error.severity = "ERROR";
    try {
      await ExecuteAtomicWrite("UPDATE", [], async () => {
        throw error;
      });
      expect.fail("expected the definitive error");
    } catch (caught) {
      expect(caught).to.equal(error);
    }
  });

  for (const { severity, code, outcome } of [
    { severity: "ERREUR", code: "22012", outcome: "throws" },
    { severity: "FEHLER", code: "57014", outcome: "throws" },
    { severity: "FATAL", code: "57P01", outcome: "unknown" },
    { severity: "ВАЖНО", code: "57P01", outcome: "unknown" },
    { severity: "PANIK", code: "XX000", outcome: "unknown" },
  ]) {
    it(`reads ${severity} ${code}, as a translated server spells it, as ${outcome}`, async () => {
      const error = new DatabaseError("translated", 0, "error");
      error.severity = severity;
      error.code = code;
      const answer = await ExecuteAtomicWrite("UPDATE", [], async () => {
        throw error;
      }).catch(() => "throws");
      expect(answer).to.equal(outcome);
    });
  }

  it("returns unknown on a rejected dispatch and never retries", async () => {
    let calls = 0;
    const outcome = await ExecuteAtomicWrite("UPDATE", [], async () => {
      calls++;
      throw new Error("connection terminated after dispatch");
    });
    expect(outcome).to.equal("unknown");
    expect(calls).to.equal(1);
  });
});
