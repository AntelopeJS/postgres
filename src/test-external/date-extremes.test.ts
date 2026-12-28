import { expect } from "chai";
import type { Schema } from "@antelopejs/interface-database/schema";

import {
  REGISTRATION_TIMEOUT_MS,
  RegisterSales,
  type SalesTables,
} from "./sales";

let sales: Schema<SalesTables>;

function FarDates() {
  return sales.instance().table("far_dates");
}

describe("the smallest and largest of an external date column", () => {
  before(async function () {
    this.timeout(REGISTRATION_TIMEOUT_MS);
    sales = await RegisterSales();
  });

  it("answers the smallest date beside one no instant holds as UTC midnight in any Node time zone, and the date key's smallest _id in text order", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Asia/Kolkata";
    try {
      expect(await FarDates().min("day").run()).to.deep.equal(
        new Date("2024-01-01T00:00:00Z"),
      );
    } finally {
      if (original === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = original;
      }
    }
    expect(await FarDates().min("_id").run()).to.equal("12024-01-01");
  });

  it("reduces only the rows a group's filter keeps", async () => {
    const firsts = await FarDates()
      .group("kind", (rows, kind) => ({
        kind,
        first: rows
          .filter((row) => row.key("day").gt(new Date("2024-06-01")))
          .min("day"),
      }))
      .run();
    expect(firsts).to.have.deep.members([
      { kind: "a", first: new Date("2025-06-01T00:00:00Z") },
      { kind: "b", first: new Date("2026-03-01T00:00:00Z") },
    ]);
  });
});
