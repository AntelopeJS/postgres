import type { ColumnDescriptor, NativeFamily } from "./external-types";
import type { Member } from "./member";
import { QuoteLiteral } from "./sql";
import type { SqlType } from "./types";

/** The bound of a `bigint`, and of any integer type not listed below. */
const BIGINT_LIMIT = "9223372036854775808";

/**
 * The power of two each integer type stops short of, and reaches when negated. A `double precision`
 * holds it exactly, where it rounds the largest `bigint` up to it.
 */
const INTEGER_LIMITS = new Map([
  ["smallint", "32768"],
  ["integer", "2147483648"],
  ["bigint", BIGINT_LIMIT],
]);

type Check = (
  value: string,
  descriptor: ColumnDescriptor,
) => string | undefined;

/** Valid input for the column's exact type, typmod included: a length, a precision, an enum label. */
const InputCheck: Check = (value, descriptor) =>
  `pg_input_is_valid(${value}, ${QuoteLiteral(descriptor.native)})`;

/** A text column with no typmod accepts any text, so it needs no check. */
const LengthCheck: Check = (value, descriptor) =>
  descriptor.native === descriptor.castType
    ? undefined
    : InputCheck(value, descriptor);

const WholeNumberCheck: Check = (value, descriptor) => {
  const limit = INTEGER_LIMITS.get(descriptor.castType) ?? BIGINT_LIMIT;
  return `(${value} = trunc(${value}) AND ${value} >= -${limit} AND ${value} < ${limit})`;
};

const RenderedCheck: Check = (value, descriptor) =>
  `pg_input_is_valid((${value})::text, ${QuoteLiteral(descriptor.native)})`;

/**
 * What a written value is checked against before the statement runs, so a value the column cannot
 * hold is refused naming its field — PostgreSQL's own errors for these name the type, not the column.
 */
const CHECKS: Partial<
  Record<SqlType["kind"], Partial<Record<NativeFamily, Check>>>
> = {
  text: {
    text: LengthCheck,
    bpchar: LengthCheck,
    uuid: InputCheck,
    enum: InputCheck,
    rendered: InputCheck,
    int: InputCheck,
    int8: InputCheck,
    numeric: InputCheck,
    date: InputCheck,
    timestamptz: InputCheck,
    timestamp: InputCheck,
    bool: InputCheck,
  },
  float: {
    int: WholeNumberCheck,
    int8: WholeNumberCheck,
    float4: RenderedCheck,
    numeric: RenderedCheck,
  },
};

/** The condition a value must meet to be written into this column, or nothing when any value fits. */
export function CheckFor(
  value: string,
  descriptor: ColumnDescriptor,
): string | undefined {
  return CHECKS[descriptor.kind.kind]?.[descriptor.family]?.(value, descriptor);
}

const SIZED_TEXT = /^character(?: varying)?\((\d+)\)$/;
const SIZED_NUMERIC = /^numeric\((\d+),(\d+)\)$/;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * Whether a constant passes its {@link CheckFor} beyond doubt, so PostgreSQL need not be asked:
 * a text with no NUL and no more bytes than its column takes characters, a uuid of the `uuid` type
 * itself, an integer within its type, or a number at least one below the bound of its `numeric`,
 * which rounds it to its scale. `false` says nothing about the value.
 */
export function SurelyFits(raw: Member, descriptor: ColumnDescriptor): boolean {
  const { kind, family, native, castType } = descriptor;
  if (kind.kind === "text" && raw.kind === "text") {
    const size = SIZED_TEXT.exec(native)?.[1];
    return native === "uuid"
      ? UUID.test(raw.value)
      : size !== undefined &&
          !raw.value.includes("\0") &&
          Buffer.byteLength(raw.value) <= Number(size);
  }
  if (kind.kind !== "float" || raw.kind !== "number") {
    return false;
  }
  if (family === "int" || family === "int8") {
    const limit = Number(INTEGER_LIMITS.get(castType) ?? BIGINT_LIMIT);
    return Number.isInteger(raw.value) && Math.abs(raw.value) < limit;
  }
  const [, precision, scale] = SIZED_NUMERIC.exec(native) ?? [];
  return native === "numeric"
    ? Number.isFinite(raw.value)
    : precision !== undefined &&
        Math.abs(raw.value) <
          Number(`1e${Number(precision) - Number(scale)}`) - 1;
}
