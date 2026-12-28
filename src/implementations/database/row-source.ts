import assert from "node:assert";
import { Cast, WithDefault } from "./coerce";
import { Defaulted, StoredAs } from "./readings";
import { DocumentKeys, type TableModel } from "./fields";
import { BuildJson } from "./jsonb";
import {
  DEFAULT_INSTANCE_ID,
  EXTRA_COLUMN,
  ID_COLUMN,
  INSTANCE_COLUMN,
} from "./utils";
import {
  type ColumnDescriptor,
  ConversionFor,
  IsNumeric,
  ReadAs,
} from "./external-types";
import {
  CarriedColumns,
  CompositeOperand,
  OperandOf,
} from "./external-operands";
import {
  type ColumnOperand,
  type Compiled,
  type NativeOperand,
  JSON_NULL,
  JsonKey,
  QualifiedColumn,
  QuoteIdentifier,
  QuoteLiteral,
} from "./sql";
import {
  IsJsonBacked,
  JsonOf,
  OPAQUE,
  KeyTypesOf,
  type KeyTypes,
  type SqlType,
  TEXT,
} from "./types";

/**
 * Field access over a row, so the same expression compiler works against native typed columns
 * and against a jsonb value.
 */
export interface RowSource {
  field(name: string, def?: Compiled): Compiled;
  /** The field read from its column as another kind, where the source reaches one that has it. */
  fieldAs?(name: string, kind: SqlType): Compiled | undefined;
  dynamicField(key: Compiled, def?: Compiled): Compiled;
  toJson(): Compiled;
  keyTypes(): KeyTypes | undefined;
  /**
   * A condition true exactly when the row is there, for a source a `LEFT JOIN` may miss. Absent,
   * `_id` being non-null is the test, which holds for every row of a table the adapter owns.
   */
  presence?(): string;
  /** What {@link toJson} assembles, for a source that reads its members out of columns. */
  stored?(): StoredDocument;
  /** What a subselect over this row selects beside its values, for a source that reads `carried`. */
  carries?(): string[];
}

export interface DocumentMember extends Compiled {
  name: string;
}

/** A row's document before it is assembled: each member where it is stored, and the jsonb merged last. */
export interface StoredDocument {
  members: DocumentMember[];
  overflow: string;
}

const EMPTY_DOCUMENT = "'{}'::jsonb";

const DEFAULT_INSTANCE_SQL = QuoteLiteral(DEFAULT_INSTANCE_ID);

function MemberKeyTypes(members: DocumentMember[]): KeyTypes {
  const keyTypes: Record<string, SqlType> = {};
  for (const member of members) {
    keyTypes[member.name] = member.type;
  }
  return keyTypes;
}

function ContainerMember(member: DocumentMember): string {
  const built = `jsonb_build_object(${QuoteLiteral(member.name)}, ${member.sql})`;
  return `(CASE WHEN ${member.sql} IS NULL THEN '{}'::jsonb ELSE ${built} END)`;
}

/**
 * Materializes named members as one jsonb document.
 *
 * Scalar members are stripped of nulls, so a NULL column reads as an absent key. Jsonb-backed
 * members are merged in separately under a null guard instead, because `jsonb_strip_nulls`
 * recurses and would otherwise delete nulls the caller stored inside their own value.
 *
 * `overflow` is merged last, for the unstructured column a table carries beside its declared
 * fields; a projection over a subset of the fields passes nothing. Its keys are unknown, so they
 * are absent from the returned type, which describes the named members only.
 *
 * A jsonb-backed member's sql is emitted twice — once by its guard — so pass an operand that is
 * cheap for the database to evaluate.
 */
export function BuildDocument(
  members: DocumentMember[],
  overflow?: string,
): Compiled {
  const scalars: string[] = [];
  const containers: string[] = [];
  for (const member of members) {
    if (IsJsonBacked(member.type)) {
      containers.push(ContainerMember(member));
      continue;
    }
    scalars.push(QuoteLiteral(member.name), member.sql);
  }
  const stripped = `jsonb_strip_nulls(${BuildJson("jsonb_build_object", scalars)})`;
  const parts = [stripped, ...containers];
  if (overflow) {
    parts.push(overflow);
  }
  return {
    sql: `(${parts.join(" || ")})`,
    type: JsonOf(MemberKeyTypes(members)),
  };
}

/** What separates the segments of a dotted name, `title.fr`, that {@link NamedField} reads. */
export const PATH_SEPARATOR = ".";

/**
 * Reads a field by the name an index, a sort, a scan or a lookup's other key takes: a member by
 * its exact name where the row declares one, and otherwise a dotted name as a path below its first
 * segment. So `title.fr` reads the `fr` member of `title`, and the index over it holds that value.
 */
export function NamedField(source: RowSource, name: string): Compiled {
  const [head, ...rest] = name.split(PATH_SEPARATOR);
  const declared = source.keyTypes();
  if (rest.length === 0 || (declared && Object.hasOwn(declared, name))) {
    return source.field(name);
  }
  return rest.reduce(
    (value, segment) => new JsonRowSource(value).field(segment),
    source.field(head),
  );
}

/** Names a key in the message {@link Defaulted} raises for a default the column cannot hold. */
function KeySubject(name: string): string {
  return `The default for key '${name}'`;
}

/**
 * How a row source reaches one physical column, *as* the type that column holds.
 *
 * The one thing a table row and a logged row disagree about, and therefore the whole of the seam
 * between them. It answers a `Compiled` rather than a bare name because the two differ in type as
 * well as in text: a table's column already **is** its declared type, while a logged one is a jsonb
 * member that has to be read as that type. Returning a name alone would let a jsonb value be
 * labelled `float` and compared as one, which is a wrong answer rather than an error.
 */
export type ColumnAddress = (column: string, type: SqlType) => Compiled;

/** A column of a real table row, which already is the type it was declared as. */
export function AliasedColumns(alias: string): ColumnAddress {
  return (column, type) => ({
    sql: QualifiedColumn(alias, column),
    type,
    owned: true,
  });
}

/**
 * A logged jsonb member read as the column it came from: a json `null` is the column being absent.
 * Lossless, since a declared jsonb-backed column cannot hold a stored json null in the first place.
 */
function Present(member: Compiled): Compiled {
  return { sql: `NULLIF(${member.sql}, ${JSON_NULL})`, type: member.type };
}

/**
 * A column of a **logged** row — a physical row stored whole in jsonb by the change log.
 *
 * Every member is read through `readings.ts:StoredAs`, which is the same table the write path
 * stores through and the expression compiler reads columns back through. A bare cast
 * would be wrong in the one direction that matters: a cast to a scalar is total only
 * *from a jsonb source*, which is exactly what this is, and `StoredAs` is where that
 * knowledge already lives rather than something to restate here.
 *
 * The row expression is spelled once per member, so pass one that is cheap — a column of the log,
 * never an assembled document.
 */
export function LoggedColumns(row: string): ColumnAddress {
  return (column, type) => {
    const member: Compiled = { sql: JsonKey(row, column), type: OPAQUE };
    return StoredAs(IsJsonBacked(type) ? Present(member) : member, type);
  };
}

/** A column's value, except in a row whose overflow document also holds the key: that one's value. */
export function UnlessKept(
  column: Compiled,
  overflow: string,
  name: string,
): Compiled {
  const kept: Compiled = { sql: JsonKey(overflow, name), type: OPAQUE };
  return {
    sql: `(CASE WHEN ${kept.sql} IS NULL THEN ${column.sql} ELSE ${Cast(kept, column.type).sql} END)`,
    type: column.type,
  };
}

export class ColumnRowSource implements RowSource {
  public constructor(
    private readonly address: ColumnAddress,
    private readonly table: TableModel,
  ) {}

  public field(name: string, def?: Compiled): Compiled {
    if (name === ID_COLUMN) {
      return Defaulted(this.address(ID_COLUMN, TEXT), def, KeySubject(name));
    }
    if (name === INSTANCE_COLUMN) {
      return Defaulted(this.instance(), def, KeySubject(name));
    }
    if (Object.hasOwn(this.table.fields, name)) {
      const spec = this.table.fields[name];
      return Defaulted(
        this.address(spec.column, spec.type),
        def,
        KeySubject(name),
      );
    }
    return WithDefault(
      { sql: JsonKey(this.overflow(), name), type: OPAQUE },
      def,
    );
  }

  /**
   * The instance a row is in, as the caller sees it rather than as it is stored.
   *
   * The default instance is stored as the empty string so it compares like any other, and is
   * answered here as SQL NULL so that it materializes as no key at all — a document carries the
   * instance it came from only when there is a named one to carry. Reading the raw column instead
   * would answer `""` for the default, which a caller would then have to know to read as absence.
   */
  private instance(): Compiled {
    const stored = this.address(INSTANCE_COLUMN, TEXT);
    return {
      sql: `NULLIF(${stored.sql}, ${DEFAULT_INSTANCE_SQL})`,
      type: TEXT,
    };
  }

  private overflow(): string {
    return this.address(EXTRA_COLUMN, OPAQUE).sql;
  }

  /**
   * A key as {@link toJson} answers it, without building the document.
   *
   * The document merges the overflow column last, so a declared key that a row also holds there
   * reads as the overflow's value: one that was stored before the field was declared and that the
   * column cannot hold, or one written by a process that does not declare the field.
   */
  public documented(name: string): Compiled {
    const column = FiniteNumber(this.field(name));
    if (!DocumentKeys(this.table).includes(name)) {
      return column;
    }
    return UnlessKept(column, this.overflow(), name);
  }

  public dynamicField(key: Compiled, def?: Compiled): Compiled {
    const document = this.toJson().sql;
    return WithDefault(
      { sql: `(${document} -> ${Cast(key, TEXT).sql})`, type: OPAQUE },
      def,
    );
  }

  private members(): DocumentMember[] {
    return DocumentKeys(this.table).map((name) => ({
      name,
      ...this.field(name),
    }));
  }

  public stored(): StoredDocument {
    return {
      members: this.members(),
      overflow: `COALESCE(${this.overflow()}, ${EMPTY_DOCUMENT})`,
    };
  }

  public toJson(): Compiled {
    const { members, overflow } = this.stored();
    return BuildDocument(members, overflow);
  }

  public keyTypes(): KeyTypes {
    return MemberKeyTypes(this.members());
  }
}

/**
 * A row source whose *document* is null when the row it addresses is not there, which is what a
 * missed `LEFT JOIN` row must read as.
 *
 * Only {@link RowSource.toJson} needs fixing: a field of a missed row is already SQL NULL, where
 * the document over all-NULL columns would be `{}`. `_id` is the test, being `NOT NULL` on any row.
 */
export class NullableRowSource implements RowSource {
  public constructor(private readonly inner: RowSource) {}

  public field(name: string, def?: Compiled): Compiled {
    return this.inner.field(name, def);
  }

  public dynamicField(key: Compiled, def?: Compiled): Compiled {
    return this.inner.dynamicField(key, def);
  }

  public toJson(): Compiled {
    const document = this.inner.toJson();
    const present =
      this.inner.presence?.() ??
      `${this.inner.field(ID_COLUMN).sql} IS NOT NULL`;
    return {
      sql: `(CASE WHEN ${present} THEN ${document.sql} END)`,
      type: document.type,
    };
  }

  public keyTypes(): KeyTypes | undefined {
    return this.inner.keyTypes();
  }
}

export class JsonRowSource implements RowSource {
  public constructor(private readonly value: Compiled) {}

  public field(name: string, def?: Compiled): Compiled {
    const raw: Compiled = {
      sql: JsonKey(this.toJson().sql, name),
      type: OPAQUE,
    };
    return WithDefault(Cast(raw, this.fieldType(name)), def);
  }

  public dynamicField(key: Compiled, def?: Compiled): Compiled {
    return WithDefault(
      { sql: `(${this.toJson().sql} -> ${Cast(key, TEXT).sql})`, type: OPAQUE },
      def,
    );
  }

  protected fieldType(name: string): SqlType {
    const keyTypes = this.keyTypes();
    if (!keyTypes || !Object.hasOwn(keyTypes, name)) {
      return OPAQUE;
    }
    return keyTypes[name];
  }

  public toJson(): Compiled {
    return Cast(
      this.value,
      this.value.type.kind === "json" ? this.value.type : OPAQUE,
    );
  }

  public keyTypes(): KeyTypes | undefined {
    return KeyTypesOf(this.value.type);
  }
}

/** A number as a json document answers it: `NaN` and the infinities are NULL, and `-0` is `0`. */
export function FiniteNumber(value: Compiled): Compiled {
  if (value.type.kind !== "float") {
    return value;
  }
  return {
    sql: `(CASE WHEN abs(${value.sql}) < 'Infinity' THEN ${value.sql} + 0 END)`,
    type: value.type,
  };
}

/**
 * The names a row of an external relation answers with, `_id` first when it has a key.
 *
 * The one owner of that list: the select list a row-mode read renders and the document a value-mode
 * read builds have to name the same members, or a nested read addresses a column its subselect
 * never selected.
 */
export function ExternalNames(model: TableModel): string[] {
  const declared = Object.keys(model.fields);
  return model.external?.key ? [ID_COLUMN, ...declared] : declared;
}

const ABSENT_TEXT: Compiled = { sql: "NULL::text", type: TEXT };

export const ABSENT_VALUE: Compiled = { sql: "NULL::jsonb", type: OPAQUE };

/**
 * Where an external row source reads its columns from.
 *
 * - `table`: the relation itself, each declared field through its descriptor's value expression.
 * - `output`: a subselect over it, whose select list already holds every value under its field name.
 * - `carried`: the same, with {@link CarriedColumns} selected beside the values.
 */
export type ExternalReads = "table" | "output" | "carried";

/**
 * Field access over a relation the adapter did not create, from the descriptors registration built.
 *
 * Every declared field is its column read as the declared kind, and `_id` is the key read as text:
 * one column's value, or the key's parts as a JSON array for a composite key. `_instance`, an
 * undeclared key and, on a keyless relation, `_id` read as absent; there is no overflow column, so
 * the document is the declared fields and `_id`, and nothing else.
 */
export class ExternalRowSource implements RowSource {
  private readonly passed: Map<string, string>;

  public constructor(
    private readonly alias: string,
    private readonly table: TableModel,
    private readonly reads: ExternalReads,
  ) {
    this.passed =
      reads === "output" ? new Map<string, string>() : CarriedColumns(table);
  }

  /** The bare column under the name this source reads it by. */
  private bare(column: string): string {
    const passed = this.passed.get(column);
    return this.column(
      this.reads === "carried" && passed !== undefined ? passed : column,
    );
  }

  public carries(): string[] {
    return [...this.passed].map(
      ([column, name]) => `${this.bare(column)} AS ${QuoteIdentifier(name)}`,
    );
  }

  private carried(columns: ColumnDescriptor[]): ColumnOperand | undefined {
    return columns.every((part) => this.passed.has(part.column))
      ? OperandOf(columns, (column) => this.bare(column))
      : undefined;
  }

  private column(name: string): string {
    return QualifiedColumn(this.alias, name);
  }

  private key(): Compiled {
    const key = this.table.external?.key;
    if (!key) {
      return ABSENT_TEXT;
    }
    if (this.reads !== "table") {
      return {
        sql: this.column(ID_COLUMN),
        type: TEXT,
        carried: this.carried(key),
      };
    }
    if (key.length === 1) {
      return this.native(key[0]);
    }
    const parts = key.map((part) => part.value(this.column(part.column)));
    return {
      sql: `(jsonb_build_array(${parts.join(", ")}))::text`,
      type: TEXT,
      native: CompositeOperand(key, (column) => this.column(column)),
    };
  }

  /** A column read through its descriptor, carrying the bare column for comparisons that can use it. */
  private native(descriptor: ColumnDescriptor): Compiled {
    const column = this.bare(descriptor.column);
    const value: Compiled = {
      sql: descriptor.value(column),
      type: descriptor.kind,
    };
    const conversion = ConversionFor(descriptor);
    if (!conversion) {
      return value;
    }
    const native: NativeOperand = {
      ...OperandOf([descriptor], (name) => this.bare(name)),
      order: [column],
      bind: conversion,
      numeric: IsNumeric(descriptor),
      ordered:
        descriptor.kind.kind === "timestamp" ? descriptor.value : undefined,
      foldsText: descriptor.foldsText,
      type: descriptor.castType,
    };
    return { ...value, native };
  }

  /** The one column behind a name, where this source reaches it bare. */
  private descriptor(name: string): ColumnDescriptor | undefined {
    const { fields, external } = this.table;
    const key = external?.key ?? [];
    const declared = Object.hasOwn(fields, name)
      ? fields[name].native
      : undefined;
    const found = name === ID_COLUMN && key.length === 1 ? key[0] : declared;
    const reached =
      found && (this.reads === "table" || this.passed.has(found.column));
    return reached ? found : undefined;
  }

  public fieldAs(name: string, kind: SqlType): Compiled | undefined {
    const descriptor = this.descriptor(name);
    const read = descriptor && ReadAs(descriptor, kind);
    return read && this.native(read);
  }

  private declared(name: string): Compiled {
    assert(Object.hasOwn(this.table.fields, name), `Unknown field ${name}`);
    const spec = this.table.fields[name];
    if (!spec.native) {
      return { sql: this.column(name), type: spec.type };
    }
    if (this.reads !== "table") {
      return {
        sql: this.column(name),
        type: spec.type,
        carried: this.carried([spec.native]),
      };
    }
    return { ...this.native(spec.native), type: spec.type };
  }

  public field(name: string, def?: Compiled): Compiled {
    if (name === ID_COLUMN) {
      return Defaulted(this.key(), def, KeySubject(name));
    }
    if (Object.hasOwn(this.table.fields, name)) {
      return Defaulted(this.declared(name), def, KeySubject(name));
    }
    return WithDefault(
      name === INSTANCE_COLUMN ? ABSENT_TEXT : ABSENT_VALUE,
      def,
    );
  }

  public dynamicField(key: Compiled, def?: Compiled): Compiled {
    const document = this.toJson().sql;
    return WithDefault(
      { sql: `(${document} -> ${Cast(key, TEXT).sql})`, type: OPAQUE },
      def,
    );
  }

  private members(): DocumentMember[] {
    return ExternalNames(this.table).map((name) => ({
      name,
      ...this.field(name),
    }));
  }

  public stored(): StoredDocument {
    return { members: this.members(), overflow: EMPTY_DOCUMENT };
  }

  public toJson(): Compiled {
    return BuildDocument(this.members());
  }

  public keyTypes(): KeyTypes {
    return MemberKeyTypes(this.members());
  }

  /** The whole-row value, which is SQL NULL on a missed row and only then, whatever its columns hold. */
  public presence(): string {
    return `(${QuoteIdentifier(this.alias)} IS DISTINCT FROM NULL)`;
  }
}
