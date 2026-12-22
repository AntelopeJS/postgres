import { EnsureTriggers } from "../implementations/database/migrate";
import { Connect, Disconnect } from "../connection";
import { Schemas, WaitForIndexes } from "../implementations/database/schema";

const SCHEMA_ID = "started_together";

/** Starts the adapter on a database and stops it once everything a start sends has run. */
async function Start(url: string): Promise<void> {
  await Connect({ url });
  await Schemas.register(SCHEMA_ID, {
    items: { fields: { sku: "string" }, indexes: { sku: {} } },
  });
  await EnsureTriggers(SCHEMA_ID, "items");
  await WaitForIndexes(SCHEMA_ID);
  await Disconnect();
}

process.once("message", (url) => {
  void Start(String(url))
    .then(
      () => "started",
      (err: unknown) => String(err),
    )
    .then((outcome) => process.send?.(outcome, () => process.exit()));
});
process.send?.("ready");
