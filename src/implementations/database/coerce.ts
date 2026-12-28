import {
  type ColumnOperand,
  type Compiled,
  JSON_NULL,
  QuoteLiteral,
} from "./sql";
import {
  ArrayOf,
  IsJsonBacked,
  IsOpaque,
  JsonOf,
  OPAQUE,
  PhysicalType,
  KeyTypesOf,
  type KeyTypes,
  type SqlType,
} from "./types";

export interface CompiledPair {
  left: Compiled;
  right: Compiled;
  type: SqlType;
  /**
   * One side is an external column kept bare and the other was converted into its type, so the
   * converted side is NULL wherever the value has no spelling in that type rather than where the
   * value itself is absent. An inequality has to read that NULL as "not equal", not as "both null".
   */
  converted?: boolean;
}

/**
 * Common type for two operands of the same operator.
 *
 * The bottom type is pulled *toward* the concrete operand, which is what lets a jsonb path be
 * compared against a known type rather than as text. Bottom is therefore not absorbing — use
 * {@link UnifyAll} to join a collection of element types, where it must be.
 */
export function Unify(left: SqlType, right: SqlType): SqlType {
  if (IsOpaque(left)) {
    return right;
  }
  if (IsOpaque(right)) {
    return left;
  }
  if (left.kind === right.kind) {
    return UnifySameKind(left, right);
  }
  return OPAQUE;
}

function UnifySameKind(left: SqlType, right: SqlType): SqlType {
  if (left.kind === "array" && right.kind === "array") {
    return ArrayOf(Unify(left.elem, right.elem));
  }
  if (left.kind === "json" && right.kind === "json") {
    return JsonOf(UnifyKeyTypes(left.keys, right.keys));
  }
  return left;
}

function UnifyKeyTypes(
  left?: KeyTypes,
  right?: KeyTypes,
): KeyTypes | undefined {
  if (!left || !right) {
    return undefined;
  }
  const keyTypes: Record<string, SqlType> = {};
  for (const [name, type] of Object.entries(left)) {
    if (Object.hasOwn(right, name)) {
      keyTypes[name] = Unify(type, right[name]);
    }
  }
  return Object.keys(keyTypes).length > 0 ? keyTypes : undefined;
}

/**
 * Common type for values that arrive from *alternative* sources, such as the two halves of a
 * union.
 *
 * Where {@link Unify} intersects two json shapes — right for two operands of one operator, since
 * a key only one side declares cannot take part in the comparison — this takes their union,
 * because every row comes from exactly one side and carries that side's keys. Picking the wrong
 * one is silent: an intersection drops the type of a key that is genuinely present in the rows,
 * and the value then decodes as raw json.
 *
 * Only the shape rule differs. Anything else — two scalars, two arrays, a shaped side against an
 * unshaped one — is {@link Unify}, so two streams of the same concrete kind widen to that kind
 * rather than to the bottom type they would then have to decode as raw json.
 */
export function Widen(left: SqlType, right: SqlType): SqlType {
  const leftKeys = KeyTypesOf(left);
  const rightKeys = KeyTypesOf(right);
  if (!leftKeys || !rightKeys) {
    return Unify(left, right);
  }
  const keyTypes = { ...leftKeys };
  for (const [name, type] of Object.entries(rightKeys)) {
    keyTypes[name] = Object.hasOwn(leftKeys, name)
      ? Unify(leftKeys[name], type)
      : type;
  }
  return JsonOf(keyTypes);
}

/**
 * Rewrites a value as the target type.
 *
 * Projecting *out* of jsonb is guarded by `jsonb_typeof`, so a key whose stored values are
 * heterogeneous yields NULL for the ones that do not fit rather than failing the whole
 * statement. A `timestamp` target carries a second guard, since `jsonb_typeof` only proves the
 * value is a string and `'"hello"'::jsonb #>> '{}'` read as a date raises `22007` and kills the
 * statement: the projection is offered to PostgreSQL's own input function first, which is the
 * same test {@link ParsesAs} applies to a declared `text` operand. One residue survives — a jsonb
 * number too large for `double precision` still raises `22003` — and it is not reachable through
 * this adapter's own write path.
 *
 * The guard makes a coercion that PostgreSQL's input parsers would have accepted — the string
 * `"42"` read as a number, the number `1` read as a boolean, the number `42` read as the text
 * `'42'` — yield NULL instead. That is deliberate: the contract compares values of different
 * types as unequal, and `#>> '{}'` being total is exactly what would make `eq("42")` match a
 * stored number. The text projection therefore sits under the same guard as the others, on
 * `'string'`, and needs no `::text` cast because `#>>` already yields text.
 */
export function Cast(value: Compiled, target: SqlType): Compiled {
  if (value.type.kind === target.kind) {
    return { sql: value.sql, type: target };
  }
  if (IsJsonBacked(value.type) && IsJsonBacked(target)) {
    return { sql: value.sql, type: target };
  }
  if (IsJsonBacked(target)) {
    return { sql: `to_jsonb(${value.sql})`, type: OPAQUE };
  }
  if (IsJsonBacked(value.type)) {
    return FromJson(value, target);
  }
  return { sql: `((${value.sql})::${PhysicalType(target)})`, type: target };
}

/** The json type a logged or a nested value must have to be read as a scalar kind. */
export const JSON_TYPEOF: Partial<Record<SqlType["kind"], string>> = {
  float: "number",
  bool: "boolean",
  text: "string",
  timestamp: "string",
};

const PARSED_KINDS: Partial<Record<SqlType["kind"], true>> = {
  timestamp: true,
};

/**
 * Tests a text expression against PostgreSQL's own input function for a type, which is the only
 * total test of "would this cast succeed" the server offers.
 *
 * Wider than JavaScript's `Date.parse` for a `timestamp` target: `now`, `today`, `tomorrow`,
 * `yesterday`, `epoch`, `infinity` and `-infinity` are all accepted spellings.
 */
export function ParsesAs(sql: string, target: SqlType): string {
  return `pg_input_is_valid(${sql}, ${QuoteLiteral(PhysicalType(target))})`;
}

function ProjectedText(value: Compiled): string {
  return `(${value.sql} #>> '{}')`;
}

function Projection(value: Compiled, target: SqlType): string {
  const text = ProjectedText(value);
  if (target.kind === "text") {
    return text;
  }
  return `(${text}::${PhysicalType(target)})`;
}

function JsonGuards(
  value: Compiled,
  target: SqlType,
  expected: string,
): string {
  const guards = [`jsonb_typeof(${value.sql}) = '${expected}'`];
  if (PARSED_KINDS[target.kind]) {
    guards.push(ParsesAs(ProjectedText(value), target));
  }
  return guards.join(" AND ");
}

function FromJson(value: Compiled, target: SqlType): Compiled {
  const projection = Projection(value, target);
  const expected = JSON_TYPEOF[target.kind];
  if (!expected) {
    return { sql: projection, type: target };
  }
  return {
    sql: `(CASE WHEN ${JsonGuards(value, target, expected)} THEN ${projection} END)`,
    type: target,
  };
}

/**
 * Element type for a collection, where the bottom type is absorbing.
 *
 * {@link Unify} alone is not associative, so folding it over three or more element types can
 * re-promote a mixed collection back to a concrete type.
 */
export function UnifyAll(types: SqlType[]): SqlType {
  if (types.length === 0) {
    return OPAQUE;
  }
  return types.reduce((left, right) =>
    IsOpaque(left) || IsOpaque(right) ? OPAQUE : Unify(left, right),
  );
}

/**
 * The two operands of a comparison at their common type.
 *
 * A column of an external relation carries its bare self beside its converted value (see
 * `NativeOperand`). When it meets an operand of its own declared kind, the column stays bare and
 * that operand is converted to the column's type for `operator` instead, which is what lets the
 * database's own index serve the comparison; two such columns of one native type compare bare.
 * An equality also compares bare two columns of one declared kind that share their operators, such
 * as an `int` and a `bigint`, and one that a subselect carries beside its value.
 * Anything else compares by value, as every owned column does.
 */
export function UnifyOperands(
  left: Compiled,
  right: Compiled,
  operator = EQUALITY,
): CompiledPair {
  const type = Unify(left.type, right.type);
  const pair = { left: Cast(left, type), right: Cast(right, type), type };
  const native = NativePair(left, right, pair, operator);
  return operator === EQUALITY ? ColumnPair(left, right, native) : native;
}

const EQUALITY = "=";

/** The operator as seen from the other side, for a native column on the right. */
const MIRRORED = new Map([
  [">", "<"],
  ["<", ">"],
  [">=", "<="],
  ["<=", ">="],
]);

function NativeSide(native: ColumnOperand, type: SqlType): Compiled {
  return { sql: native.sql, type };
}

/** The pair with both columns bare where one operator compares them, and as it was otherwise. */
function ColumnPair(
  left: Compiled,
  right: Compiled,
  pair: CompiledPair,
): CompiledPair {
  const own = left.native ?? left.carried;
  const other = right.native ?? right.carried;
  if (
    !own ||
    own.operators !== other?.operators ||
    left.type.kind !== right.type.kind
  ) {
    return pair;
  }
  return {
    ...pair,
    left: NativeSide(own, pair.type),
    right: NativeSide(other, pair.type),
  };
}

function NativePair(
  left: Compiled,
  right: Compiled,
  pair: CompiledPair,
  operator: string,
): CompiledPair {
  const type = pair.type;
  if (left.native && right.native) {
    if (left.native.type !== right.native.type) {
      return pair;
    }
    return {
      left: NativeSide(left.native, type),
      right: NativeSide(right.native, type),
      type,
    };
  }
  if (left.native && type.kind === left.type.kind) {
    const converted = left.native.bind(pair.right.sql, operator);
    return {
      left: NativeSide(left.native, type),
      right: { sql: converted, type },
      type,
      converted: true,
    };
  }
  if (right.native && type.kind === right.type.kind) {
    const mirrored = MIRRORED.get(operator) ?? operator;
    const converted = right.native.bind(pair.left.sql, mirrored);
    return {
      left: { sql: converted, type },
      right: NativeSide(right.native, type),
      type,
      converted: true,
    };
  }
  return pair;
}

/**
 * The absence a default answers, which a jsonb-backed operand spells two ways.
 * A stored json null is `'null'::jsonb` rather than SQL NULL, so `COALESCE` alone never fires.
 */
function Absent(pair: CompiledPair): string {
  if (!IsJsonBacked(pair.type)) {
    return pair.left.sql;
  }
  return `NULLIF(${pair.left.sql}, ${JSON_NULL})`;
}

/**
 * Common type for a value and the default standing in for its absence.
 * Not {@link Unify}: a jsonb-backed value keeps its kind and the default is lifted to jsonb.
 */
function DefaultType(value: SqlType, def: SqlType): SqlType {
  if (IsJsonBacked(value) && value.kind !== def.kind) {
    return OPAQUE;
  }
  return Unify(value, def);
}

/** Whether a default of null leaves a value as it is: a typed column spells every absence as NULL. */
export function AnswersItself(value: Compiled, def: Compiled): boolean {
  return (
    def.sql === JSON_NULL && value.owned === true && !IsJsonBacked(value.type)
  );
}

export function WithDefault(value: Compiled, def?: Compiled): Compiled {
  if (!def || AnswersItself(value, def)) {
    return value;
  }
  const type = DefaultType(value.type, def.type);
  const pair: CompiledPair = {
    left: Cast(value, type),
    right: Cast(def, type),
    type,
  };
  return {
    sql: `COALESCE(${Absent(pair)}, ${pair.right.sql})`,
    type: pair.type,
  };
}
