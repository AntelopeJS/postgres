import type { ColumnDescriptor, NativeFamily } from "./external-types";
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
