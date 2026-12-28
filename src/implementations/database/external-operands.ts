import {
  type ColumnDescriptor,
  ConversionFor,
  OperatorsOf,
} from "./external-types";
import type { TableModel } from "./fields";
import type { ColumnOperand, NativeOperand } from "./sql";

type ColumnOf = (column: string) => string;

/** The columns as one side of an equality: a column alone, or the row of a composite key. */
export function OperandOf(
  columns: ColumnDescriptor[],
  address: ColumnOf,
): ColumnOperand {
  const [first, ...rest] = columns;
  if (rest.length === 0) {
    return { sql: address(first.column), operators: OperatorsOf(first) };
  }
  const row = columns.map((part) => address(part.column)).join(", ");
  return {
    sql: `ROW(${row})`,
    operators: `record(${columns.map(OperatorsOf).join(", ")})`,
  };
}

/** A composite `_id`, which a well-formed key spells as one JSON array of the parts' text. */
function JsonKeyOf(other: string): string {
  return `((CASE WHEN pg_input_is_valid(${other}, 'jsonb') THEN ${other} END)::jsonb)`;
}

/**
 * One part of a composite `_id`, as text, and only from an array of exactly the key's width.
 * The `CASE`s are nested rather than joined by `AND`, which SQL does not promise to evaluate in
 * order: `jsonb_array_length` raises on anything but an array.
 */
function KeyPart(document: string, position: number, width: number): string {
  const part = `(${document} ->> ${position})`;
  const sized = `(CASE WHEN jsonb_array_length(${document}) = ${width} THEN ${part} END)`;
  return `(CASE WHEN jsonb_typeof(${document}) = 'array' THEN ${sized} END)`;
}

const Unconverted = (other: string): string => other;

/**
 * A composite key compared as the row of its columns, which its primary key index serves, against
 * a `_id` decoded part by part, each part converted to its column's type under its own guard. A
 * malformed `_id` — not json, not an array, the wrong width, a part its column cannot hold — has a
 * NULL part, and a row with a NULL part matches nothing.
 */
export function CompositeOperand(
  key: ColumnDescriptor[],
  column: ColumnOf,
): NativeOperand {
  const conversions = key.map((part) => ConversionFor(part) ?? Unconverted);
  const parts = (other: string, operator: string) => {
    const document = JsonKeyOf(other);
    return conversions.map((convert, position) =>
      convert(KeyPart(document, position, key.length), operator),
    );
  };
  return {
    ...OperandOf(key, column),
    order: key.map((part) => column(part.column)),
    bind: (other, operator) => `ROW(${parts(other, operator).join(", ")})`,
    parts,
    numeric: false,
    foldsText: false,
    type: `record(${key.map((part) => part.castType).join(", ")})`,
  };
}

function IsConverted(descriptor: ColumnDescriptor): boolean {
  return descriptor.value(descriptor.column) !== descriptor.column;
}

/**
 * The columns a subselect over an external relation passes on bare, each with its name there: those
 * whose value is a conversion that no index holds, and every part of a composite key.
 */
export function CarriedColumns(model: TableModel): Map<string, string> {
  const key = model.external?.key ?? [];
  const fields = Object.values(model.fields).flatMap(
    (spec) => spec.native ?? [],
  );
  const carried = [
    ...key.filter((part) => key.length > 1 || IsConverted(part)),
    ...fields.filter((field) => IsConverted(field) && ConversionFor(field)),
  ];
  const columns = new Set(carried.map((descriptor) => descriptor.column));
  return new Map(
    [...columns].map((column, index) => [column, `_native.${index}`]),
  );
}
