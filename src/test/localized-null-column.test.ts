import { expect } from "chai";
import { Schema } from "@antelopejs/interface-database";
import { RegisterSchema } from "@antelopejs/interface-database-decorators/database";
import { BasicDataModel } from "@antelopejs/interface-database-decorators/model";
import { RegisterTable } from "@antelopejs/interface-database-decorators/schema";
import { Field, Table } from "@antelopejs/interface-database-decorators/table";
import {
  LocalizationModifier,
  Localized,
} from "@antelopejs/interface-database-decorators/modifiers/localization";

const SCHEMA = "localized_null_column";

@RegisterTable("products", SCHEMA)
class Product extends Table.with(LocalizationModifier) {
  @Field("string") declare name: string;
  @Localized() @Field("string") declare description: string;
}

const Products = BasicDataModel(Product, "products");

function Present<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) {
    throw new Error("expected a value");
  }
  return value;
}

describe("a @Localized field whose column is NULL", () => {
  let products: InstanceType<typeof Products>;

  before(async () => {
    await RegisterSchema(SCHEMA);
    products = new Products(Present(Schema.get(SCHEMA)).instance("tenant"));
  });

  beforeEach(async () => {
    await products.table.delete().run();
  });

  it("stores a value written to a row read back with a NULL column, and reads it back", async () => {
    await products.table.insert({ _id: "prod-06", name: "Lamp" }).run();

    const row = Present(await products.get("prod-06"));
    row.localize("*", ["description"]).description = {
      en: "A lamp",
      fr: "Une lampe",
    };
    await products.table.get("prod-06").update(Products.toDatabase(row)).run();

    const stored = Present(await products.get("prod-06"));
    expect(stored.localize("fr").description).to.equal("Une lampe");
    expect(stored.localize("en").description).to.equal("A lamp");
  });
});
