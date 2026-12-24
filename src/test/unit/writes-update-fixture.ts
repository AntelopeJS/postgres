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

export function Changes(assignments: string): string {
  return (
    `${UPDATE} ${assignments} WHERE ${EVERY_ROW_CONDITIONS}` +
    ` AND ${UnchangedRows(assignments)}`
  );
}

export function Update(document: WriteDocument): Written {
  return Write(CallerRoot().get(KEY).update(document));
}
