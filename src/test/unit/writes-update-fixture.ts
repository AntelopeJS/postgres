import {
  CallerRoot,
  EVERY_ROW_CONDITIONS,
  TABLE,
  UnchangedRows,
  Write,
  type WriteDocument,
  type Written,
} from "./pipeline-fixture";

export const UPDATE = `UPDATE ${TABLE} AS "t0" SET`;

export const EXISTING_EXTRA = `COALESCE("t0"."_extra", '{}'::jsonb)`;

export const KEY = "k";

export const NICKNAME = "z";

export const AGE = 40;

export const RAISE = 1;

/** The assignment that takes the fields a payload names out of the overflow document of a row that holds one. */
export function Drops(...names: string[]): string {
  const keys = `array[${names.map((name) => `'${name}'`).join(", ")}]::text[]`;
  return (
    `"_extra" = (CASE WHEN ${EXISTING_EXTRA} ?| ${keys}` +
    ` THEN (${EXISTING_EXTRA} - ${keys}) ELSE ${EXISTING_EXTRA} END)`
  );
}

export function Changes(assignments: string): string {
  return (
    `${UPDATE} ${assignments} WHERE ${EVERY_ROW_CONDITIONS}` +
    ` AND ${UnchangedRows(assignments)}`
  );
}

export function Update(document: WriteDocument): Written {
  return Write(CallerRoot().get(KEY).update(document));
}
