import { JSON_TYPEOF } from "./coerce";
import { DocumentKeys, type TableModel } from "./fields";
import { IsBoolean, IsDocument, IsNumber, IsString } from "./guards";
import { OwnCell, ReviveValue, type RowObject, type RowValue } from "./result";
import { type SqlType, TEXT } from "./types";
import { DEFAULT_INSTANCE_ID, EXTRA_COLUMN, INSTANCE_COLUMN } from "./utils";

/** Reads one side of an event as a feed's statement answered it, `null` where the side has no row. */
export interface SideReader {
  /** Whether {@link SideReader.read} answers for this value what PostgreSQL would. */
  canRead(value: RowValue): boolean;
  read(value: RowValue): RowValue;
}

type CellTest = (cell: RowValue) => boolean;

interface LoggedMember {
  readonly name: string;
  readonly column: string;
  readonly kind: SqlType["kind"];
  /** Whether a cell is of the json type the column is read from. */
  readonly holds: CellTest;
}

const JSON_TESTS = new Map<string | undefined, CellTest>([
  ["string", IsString],
  ["number", IsNumber],
  ["boolean", IsBoolean],
]);

const AnyJson: CellTest = () => true;

/** The one key that assigning to an object does not add to it. */
const PROTOTYPE_KEY = "__proto__";

/** The order jsonb keeps its keys in: by length in bytes, then by the bytes. */
function InJsonbOrder(left: string, right: string): number {
  return (
    Buffer.byteLength(left) - Buffer.byteLength(right) ||
    Buffer.compare(Buffer.from(left), Buffer.from(right))
  );
}

function LoggedMembers(table: TableModel): LoggedMember[] {
  return DocumentKeys(table)
    .sort(InJsonbOrder)
    .map((name) => {
      const spec = Object.hasOwn(table.fields, name)
        ? table.fields[name]
        : { column: name, type: TEXT };
      const { kind } = spec.type;
      const holds = JSON_TESTS.get(JSON_TYPEOF[kind]) ?? AnyJson;
      return { name, column: spec.column, kind, holds };
    });
}

const LOGGED_INSTANT =
  /^\d{4}-(?:0[1-9]|1[0-2])-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?[+-](?:0\d|1[0-5]):[0-5]\d$/;
const DAY_LENGTH = "2024-01-01".length;
const FIRST_INSTANT = Date.parse("0001-01-01T00:00:00Z");
const LAST_INSTANT = Date.parse("9999-12-31T23:59:59.999Z");

/**
 * Whether `Date` and PostgreSQL read one instant out of the text. `Date` rolls a day that its month
 * does not have over to the next month, so the day has to come back as it was spelled.
 */
function IsSharedInstant(text: string): boolean {
  const day = LOGGED_INSTANT.exec(text)?.[1];
  if (day === undefined) {
    return false;
  }
  const instant = Date.parse(text);
  return (
    instant >= FIRST_INSTANT &&
    instant <= LAST_INSTANT &&
    new Date(text.slice(0, DAY_LENGTH)).getUTCDate() === Number(day)
  );
}

/** The kinds whose json value PostgreSQL parses again, and when `JSON.parse` already read the same. */
const SHARED_READINGS: Partial<Record<SqlType["kind"], CellTest>> = {
  timestamp: (cell) => !IsString(cell) || IsSharedInstant(cell),
  float: (cell) => !IsNumber(cell) || Number.isFinite(cell),
};

/**
 * Reads a row the change log stored as the document that `ColumnRowSource.toJson` builds of it over
 * `LoggedColumns`, key order included: a member of another json type than its column's is absent,
 * and `_extra` answers for every key it holds. It can read a row only where no value needs
 * PostgreSQL's own input functions; the caller asks PostgreSQL for the document of any other.
 */
export function LoggedRowReader(table: TableModel, type: SqlType): SideReader {
  const members = LoggedMembers(table);
  const parsed = members.flatMap(({ column, kind }) => {
    const isShared = SHARED_READINGS[kind];
    return isShared ? [{ column, isShared }] : [];
  });
  return {
    canRead: (row) => {
      if (!IsDocument(row)) {
        return true;
      }
      const overflow = OwnCell(row, EXTRA_COLUMN) ?? {};
      return (
        IsDocument(overflow) &&
        !Object.hasOwn(overflow, PROTOTYPE_KEY) &&
        parsed.every(({ column, isShared }) => isShared(OwnCell(row, column)))
      );
    },
    read: (row) => {
      if (!IsDocument(row)) {
        return row;
      }
      const stored = OwnCell(row, EXTRA_COLUMN);
      const overflow: RowObject = IsDocument(stored) ? stored : {};
      const added = Object.keys(overflow).sort(InJsonbOrder);
      const document: RowObject = {};
      let next = 0;
      for (const { name, column, holds } of members) {
        while (next < added.length && InJsonbOrder(added[next], name) < 0) {
          document[added[next]] = overflow[added[next]];
          next++;
        }
        const cell = OwnCell(row, column) ?? null;
        const isDefaultInstance =
          name === INSTANCE_COLUMN && cell === DEFAULT_INSTANCE_ID;
        if (cell !== null && holds(cell) && !isDefaultInstance) {
          document[name] = cell;
        }
      }
      return ReviveValue({ ...document, ...overflow }, type);
    },
  };
}

/** Reads the document PostgreSQL built, which leaves only the revival to do. */
export function DocumentReader(type: SqlType): SideReader {
  return {
    canRead: () => true,
    read: (document) => ReviveValue(document, type),
  };
}
