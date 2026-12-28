import { WithDefault } from "./coerce";
import {
  ABSENT_VALUE,
  type ColumnRowSource,
  FiniteNumber,
  JsonRowSource,
  type RowSource,
} from "./row-source";
import { type Compiled, JSON_NULL } from "./sql";
import { IsJsonBacked, type KeyTypes } from "./types";

/** Field access over a table row that answers what the row's document would, member by member. */
export class DocumentRowSource implements RowSource {
  public constructor(private readonly row: ColumnRowSource) {}

  public field(name: string, def?: Compiled): Compiled {
    return WithDefault(this.row.documented(name), def);
  }

  public dynamicField(key: Compiled, def?: Compiled): Compiled {
    return this.row.dynamicField(key, def);
  }

  public toJson(): Compiled {
    return this.row.toJson();
  }

  public keyTypes(): KeyTypes {
    return this.row.keyTypes();
  }
}

/** The members a stage writes over a document, by name; `undefined` for one it removes. */
export type Overlay = ReadonlyMap<string, Compiled | undefined>;

/**
 * Field access over a document made by overlaying members on another one, each read where it is
 * rather than out of the document, with the value the document would answer.
 */
export class OverlayRowSource extends JsonRowSource {
  public constructor(
    document: Compiled,
    private readonly below: RowSource | undefined,
    private readonly overlay: Overlay,
  ) {
    super(document);
  }

  public field(name: string, def?: Compiled): Compiled {
    if (this.below && !this.overlay.has(name)) {
      return this.below.field(name, def);
    }
    const member = this.overlay.get(name);
    return WithDefault(
      member ? DocumentMemberValue(member) : ABSENT_VALUE,
      def,
    );
  }
}

/** A member as the document it was written into answers it, where an absent value is a json null. */
function DocumentMemberValue(member: Compiled): Compiled {
  return IsJsonBacked(member.type)
    ? { sql: `COALESCE(${member.sql}, ${JSON_NULL})`, type: member.type }
    : FiniteNumber(member);
}

/**
 * Field access over a document whose members are still at hand, each read where it is rather than
 * out of the document, with the value the document would answer.
 */
export class RecordRowSource extends JsonRowSource {
  public constructor(private readonly document: Compiled) {
    super(document);
  }

  public field(name: string, def?: Compiled): Compiled {
    const parts = this.document.parts;
    const index = parts?.names?.indexOf(name) ?? -1;
    const member = parts?.values[index];
    return member
      ? WithDefault(FiniteNumber(member), def)
      : super.field(name, def);
  }
}
