import { ID_COLUMN, INSTANCE_COLUMN } from "./utils";
import { Cast, WithDefault } from "./coerce";
import {
  BuildDocument,
  type DocumentMember,
  FiniteNumber,
  JsonRowSource,
  type StoredDocument,
  UnlessKept,
} from "./row-source";
import {
  type Compiled,
  JsonKey,
  QualifiedColumn,
  QuoteIdentifier,
} from "./sql";
import {
  JsonOf,
  type KeyTypes,
  OPAQUE,
  PhysicalType,
  type SqlType,
} from "./types";

const OVERFLOW_COLUMN = "rest";

/** The keys every write routes to a column of their own, so that no overflow document holds one. */
const COLUMN_ONLY: readonly string[] = [ID_COLUMN, INSTANCE_COLUMN];

/**
 * The keys the rows of a union answer with: the type each is read as, and the type of the column
 * both sides put it in, which is jsonb where the sides declare the key with different types.
 */
export interface UnionKeys {
  declared: KeyTypes;
  held: KeyTypes;
}

function MemberColumn(index: number): string {
  return `f${index}`;
}

/** The columns that hold every member of both sides without changing the value of one. */
export function HeldTypes(sides: readonly StoredDocument[]): KeyTypes {
  const held: Record<string, SqlType> = {};
  for (const { name, type } of sides.flatMap((side) => side.members)) {
    const agrees = !Object.hasOwn(held, name) || held[name].kind === type.kind;
    held[name] = agrees ? type : OPAQUE;
  }
  return held;
}

function HeldValue(member: DocumentMember | undefined, type: SqlType): string {
  if (!member) {
    return `NULL::${PhysicalType(type)}`;
  }
  const { sql } = Cast(member, type);
  return type.kind === "text" ? `(${sql})::text COLLATE "default"` : sql;
}

/**
 * The select list that puts one side's row in the columns a {@link UnionRowSource} reads.
 *
 * A text is spelled as plain `text` in the default collation, which is how a document compares it,
 * so that two external columns of different collations or types still meet.
 */
export function SideColumns(side: StoredDocument, held: KeyTypes): string {
  const members = new Map(side.members.map((member) => [member.name, member]));
  const columns = Object.entries(held).map(
    ([name, type], index) =>
      `${HeldValue(members.get(name), type)} AS ${QuoteIdentifier(MemberColumn(index))}`,
  );
  const overflow = `${side.overflow} AS ${QuoteIdentifier(OVERFLOW_COLUMN)}`;
  return [...columns, overflow].join(", ");
}

function StoredIn(alias: string, held: KeyTypes): StoredDocument {
  return {
    members: Object.entries(held).map(([name, type], index) => ({
      name,
      sql: QualifiedColumn(alias, MemberColumn(index)),
      type,
    })),
    overflow: QualifiedColumn(alias, OVERFLOW_COLUMN),
  };
}

/** A column as the document answers it, which spells no `NaN`, no infinity and no negative zero. */
function DocumentReading(value: Compiled): Compiled {
  return value.type.kind === "float"
    ? { sql: `(${FiniteNumber(value).sql} + 0)`, type: value.type }
    : value;
}

/**
 * Field access over the rows of a union, whose sides both select {@link SideColumns}.
 *
 * Each key answers what the row's document would, without building it: the overflow is merged last
 * there, so a declared key that a row also keeps in its overflow reads as the overflow's value.
 *
 * Every side selects an overflow, so a row that an outer join missed is the only one without it, and
 * its document is NULL.
 */
export class UnionRowSource extends JsonRowSource {
  private readonly document: StoredDocument;

  public constructor(
    alias: string,
    private readonly keys: UnionKeys,
  ) {
    const document = StoredIn(alias, keys.held);
    super({
      sql: BuildDocument(document.members, document.overflow).sql,
      type: JsonOf(keys.declared),
    });
    this.document = document;
  }

  public stored(): StoredDocument {
    return this.document;
  }

  public field(name: string, def?: Compiled): Compiled {
    const member = this.document.members.find((held) => held.name === name);
    const { overflow } = this.document;
    if (!member) {
      return WithDefault({ sql: JsonKey(overflow, name), type: OPAQUE }, def);
    }
    const column = DocumentReading(Cast(member, this.fieldType(name)));
    return WithDefault(
      COLUMN_ONLY.includes(name) ? column : UnlessKept(column, overflow, name),
      def,
    );
  }

  /** The columns this source reads, as a select list that keeps their names. */
  public columns(): string {
    const { members, overflow } = this.document;
    return [...members.map((member) => member.sql), overflow].join(", ");
  }

  /** The same row, read from a subselect of {@link columns} at another alias. */
  public over(alias: string): UnionRowSource {
    return new UnionRowSource(alias, this.keys);
  }
}
