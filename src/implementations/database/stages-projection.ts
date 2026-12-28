import assert from "node:assert";
import { AsJson } from "./readings";
import { WithDefault } from "./coerce";
import { type Compiled, QuoteLiteral } from "./sql";
import {
  JsonOf,
  OPAQUE,
  KeyTypesOf,
  MergeKeyTypes,
  type SqlType,
} from "./types";
import {
  DecodeFunction,
  DecodeValue,
  NULL_JSON,
  type RecordedFunction,
  RecordedLambda,
  WithBoundArguments,
} from "./value";
import type { DecodingContext } from "./context";
import type { PipelineStage, PipelineStageMap } from "./pipeline";
import {
  BuildDocument,
  ColumnRowSource,
  type DocumentMember,
  type RowSource,
} from "./row-source";
import type { Overlay } from "./document-source";
import { ARRAY_TYPEOF, HeldOnce, OBJECT_TYPEOF, TextArray } from "./jsonb";
import { FIRST_OPERAND, FieldNames, FieldOf, RequireOperand } from "./stage";
import {
  CurrentValue,
  type Relation,
  SetOverlay,
  SetPlainProjection,
  SetProjection,
} from "./relation";
import { OpenMembers, Prepare, type RelationFlag } from "./render";
import { ClassifyMember, type Member } from "./member";
import { MERGE_STAGE } from "./stages-object";
import { ARG_STAGE } from "./subquery";

/**
 * Every projection stage is blocked by a pending projection and by nothing else.
 * Inlining one into the next would square the text; these reshape rows without selecting them.
 */
const PROJECTION_BLOCKERS: readonly RelationFlag[] = ["projection"];

const KEPT_COLUMN = "kept";
/** The most members a read selects as columns, under the 1,664 entries of a target list. */
const MOST_COLUMNS = 1600;
const CONTAINER_TYPES = [OBJECT_TYPEOF, ARRAY_TYPEOF]
  .map(QuoteLiteral)
  .join(", ");

const KeyStage: PipelineStage = (relation, stage, context) => {
  const prepared = Prepare(relation, PROJECTION_BLOCKERS, context);
  return SetProjection(prepared, FieldOf(prepared.source, stage, context));
};

const DefaultStage: PipelineStage = (relation, stage, context) => {
  const prepared = Prepare(relation, PROJECTION_BLOCKERS, context);
  const def =
    DecodeValue(ClassifyMember(stage.args[FIRST_OPERAND]), context) ??
    NULL_JSON;
  return SetProjection(prepared, WithDefault(CurrentValue(prepared), def));
};

/**
 * Applies the mapper to each row, binding the relation's own source as its parameter.
 * Binding the source rather than a document is what keeps `map(d => d.key("name"))` a bare column.
 */
const MapStage: PipelineStage = (relation, stage, context) => {
  const mapper = RecordedLambda(stage, FIRST_OPERAND);
  const record = MergedRecord(mapper);
  const members = record && OpenMembers(relation);
  if (members) {
    return MergeRecord(relation, members, mapper, record, context);
  }
  const prepared = Prepare(relation, PROJECTION_BLOCKERS, context);
  const body = DecodeFunction(mapper, context, [prepared.source]);
  const value = RequireOperand(body, stage, FIRST_OPERAND);
  const mappedRecord = value.parts?.names ? value : undefined;
  const mapped =
    mappedRecord && OpenMembers(prepared)
      ? SetOverlay(prepared, value, undefined, MembersOf(value))
      : SetProjection(prepared, value);
  mapped.mappedRecord = mappedRecord;
  return mapped;
};

/** The record a mapper merges into its own row, for a mapper that does nothing else. */
function MergedRecord(mapper: RecordedFunction): Member | undefined {
  const [[parameter], body] = mapper.args;
  const mapped = ClassifyMember(body);
  if (mapped.kind !== "proxy") {
    return undefined;
  }
  const [row, merge, ...rest] = mapped.value.build();
  const mergesRow =
    row?.stage === ARG_STAGE &&
    String(row.args[FIRST_OPERAND]) === String(parameter) &&
    merge?.stage === MERGE_STAGE &&
    rest.length === 0;
  const record = mergesRow
    ? ClassifyMember(merge.args[FIRST_OPERAND])
    : undefined;
  return record?.kind === "record" ? record : undefined;
}

/** `map(row => row.merge({…}))`, whose members a later stage can still read one by one. */
function MergeRecord(
  relation: Relation,
  below: RowSource,
  mapper: RecordedFunction,
  record: Member,
  context: DecodingContext,
): Relation {
  const row = relation.projection ? below : relation.source;
  const merged = WithBoundArguments(mapper, context, [row], () =>
    DecodeValue(record, context),
  );
  assert(merged, "A record always decodes to a document");
  const document = CurrentValue(relation);
  return SetOverlay(
    relation,
    {
      sql: `(${document.sql} || ${merged.sql})`,
      type: MergeKeyTypes(document.type, merged.type),
    },
    below,
    MembersOf(merged),
  );
}

function MembersOf(record: Compiled): Overlay {
  const names = record.parts?.names ?? [];
  return new Map(
    names.map((name, index) => [name, record.parts?.values[index]]),
  );
}

/**
 * Builds a document from the named fields alone, through the shared document builder.
 * `_id` is a field like any other here, present only if it was asked for. Over table columns it
 * also keeps its members, so that a read ending here selects them rather than the document.
 */
const PluckStage: PipelineStage = (relation, stage, context) => {
  const prepared = Prepare(relation, PROJECTION_BLOCKERS, context);
  const source = prepared.source;
  const members = FieldNames(stage).map((name): DocumentMember => ({
    name,
    ...source.field(name),
  }));
  const named = new Map(members.map((member) => [member.name, member]));
  const columnar =
    source instanceof ColumnRowSource &&
    !prepared.distinct &&
    named.size <= MOST_COLUMNS &&
    !named.has("__proto__");
  const plucked = SetPlainProjection(prepared, BuildDocument(members), source);
  if (columnar) {
    plucked.plucked = [...named.values()].sort(
      (a, b) =>
        Buffer.byteLength(a.name) - Buffer.byteLength(b.name) ||
        Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
    );
  }
  return plucked;
};

function RemainingType(type: SqlType, removed: readonly string[]): SqlType {
  const keyTypes = KeyTypesOf(type);
  if (!keyTypes) {
    return OPAQUE;
  }
  const kept = Object.entries(keyTypes).filter(
    ([name]) => !removed.includes(name),
  );
  return JsonOf(Object.fromEntries(kept));
}

/**
 * Removes the named keys from whatever the relation currently yields.
 * A scalar would raise, so the guard excludes it and answers NULL; it reads its operand once.
 */
function Remaining(
  value: Compiled,
  removed: readonly string[],
  alias: string,
): Compiled {
  return {
    sql: HeldOnce({
      value: AsJson(value).sql,
      column: KEPT_COLUMN,
      alias,
      select: (column) => `${column} - ${TextArray(removed)}`,
      guard: (column) => `jsonb_typeof(${column}) IN (${CONTAINER_TYPES})`,
    }),
    type: RemainingType(value.type, removed),
  };
}

const WithoutStage: PipelineStage = (relation, stage, context) => {
  const removed = FieldNames(stage);
  const members = OpenMembers(relation);
  if (members) {
    const document = CurrentValue(relation);
    return SetOverlay(
      relation,
      {
        sql: `(${document.sql} - ${TextArray(removed)})`,
        type: RemainingType(document.type, removed),
      },
      members,
      new Map(removed.map((name) => [name, undefined])),
    );
  }
  const prepared = Prepare(relation, PROJECTION_BLOCKERS, context);
  const value = Remaining(CurrentValue(prepared), removed, context.nextAlias());
  return SetProjection(prepared, value);
};

/** The stages that reshape what each row yields, moving the relation into value mode. */
export const PROJECTION_STAGES: PipelineStageMap = {
  key: KeyStage,
  default: DefaultStage,
  map: MapStage,
  pluck: PluckStage,
  without: WithoutStage,
};
