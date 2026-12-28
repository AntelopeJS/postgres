---
title: Behaviour worth knowing
description: Reference for the PostgreSQL module's queries that answer instead of throwing where the answer may surprise you, and where it differs from the MongoDB and RethinkDB backends.
mode: reference
---

These queries answer instead of throwing, and the answer may not be the one you expected.

## Reading a value

| Behaviour                                                                              | Detail                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default(undefined)` defaults to nothing rather than being refused                     | A `default` naming no value at all is a null one, so the stage is a no-op instead of an error. It is how a caller writes "answer nothing if it is not there", and both other backends read it that way                                            |
| A `default` supplies an _alternative value_, not a value of the field's type           | `key("status").eq("completed").default("pending")` substitutes a string for a boolean and is legal. A `key(name, def)` default is the other thing: it is read as the declared column's type, which is what keeps its index and its `Date` revival |
| Truthiness follows JavaScript, so `[]`, `{}` and the string `"false"` are all **true** | Only `null`, `false`, `0` and `""` are false. `NaN` and `undefined` have no JSON spelling to store                                                                                                                                                |
| `not()` on a key that is absent or of the wrong type answers **true**                  | It matches `!undefined`. A plain SQL `NOT NULL` is NULL and would drop the row from the filter that reads it                                                                                                                                      |
| `ne` counts a value that is not there as unequal to one that is                        | The row is kept. A plain `<>` is NULL whenever either side is, and would drop it. Both other backends count it the same way                                                                                                                       |

## Selecting rows

| Behaviour                                                                                  | Detail                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getAll` cannot address a single array-valued key                                          | An array at the top level is always read as a _key list_, since the interface supplies no marker distinguishing the two. Both other backends read it the same way                                                                                                                                                                                     |
| A `null` key is a value, not an open bound                                                 | The interface has no spelling for an open-ended `between`, and reading `null` as one would answer a different question. On an _undeclared_ key it matches a stored JSON null; on a **declared** field it becomes SQL NULL and so matches nothing at all, including rows whose value is null. A declared null is stored as absence for the same reason |
| `getAll` on a field declared as an array matches by _containment_                          | The key is looked for among the elements of the stored list rather than compared against the list itself. See [storage](./storage.md) for the index that serves it                                                                                                                                                                                    |
| `orderBy`, `getAll` and `between` on an _undeclared_ field use jsonb's type-first ordering | There is no declared type to compare by, and no index to serve it                                                                                                                                                                                                                                                                                     |
| Every document carries the instance it came from under `_instance`                         | Which is what lets a `CROSS_INSTANCE` read tell its rows apart. The default instance carries no key at all, matching the MongoDB backend, where a default-instance document stores a null one                                                                                                                                                         |
| `get(k)` under `CROSS_INSTANCE` picks the lowest `_instance` holding the key               | `_id` is unique _per instance_, so reading every instance at once makes one key name one row per instance. The same row is chosen on every call, and it is the row a subsequent delete removes                                                                                                                                                        |

## Shaping a stream

| Behaviour                                                                                         | Detail                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pluck` keeps the nulls stored _inside_ a jsonb field, and returns `_id` only if you asked for it | `_id` is a field like any other here, which is what both other backends do                                                                                                                                                                       |
| `without` over an _array_ removes matching **elements**, not keys                                 | `["a","b"]` without `"a"` is `["b"]`. It is not what removing a key means, but it cannot fail, so it is left to answer                                                                                                                           |
| `without` over a value that is neither an object nor an array answers `null`                      | Subtracting from a scalar raises in PostgreSQL and would lose the whole statement, so it is guarded rather than allowed to fail. The row survives with a null in place of the value                                                              |
| `distinct(field)` also _projects_ that field                                                      | `distinct("isElectric")` yields a stream of booleans rather than of documents. Without a field the relation keeps whatever it was already yielding                                                                                               |
| `distinct` discards the ordering ahead of it                                                      | `SELECT DISTINCT … ORDER BY <other>` is not valid SQL. Both other backends drop it too                                                                                                                                                           |
| Successive `orderBy` stages are stable sorts, so the **last one written wins**                    | Sort by name, then by age, and ties in age stay in name order                                                                                                                                                                                    |
| A `slice` bound on a _stream_ is clamped; one on an _array_ counts from the end                   | `slice(-3)` over an array is the last three elements, and a fractional bound truncates toward zero. Over a stream a bare negative `LIMIT` raises and loses the whole statement, so it is clamped instead. A `NaN` offset starts at the first row |
| `union` never deduplicates                                                                        | The interface asserts that a stream unioned with itself is twice as long. The result's type is the union of _both_ sides' declared keys, so a key only one side declares still decodes                                                           |

## Joins and lookups

| Behaviour                                                                                        | Detail                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lookup`'s array form does not preserve the local key's order                                    | The elements come back in the order PostgreSQL reads them, through an index or a scan, so `["B","A"]` and `["A","B"]` can both answer `["A","B"]`. That order is not guaranteed                                          |
| `lookup`'s array form answers `[]`, never `null`, when nothing matched                           | The interface's own return type promises an array                                                                                                                                                                        |
| A `lookup` over a value that turns out to be a scalar answers `[scalar, looked]`                 | A declared jsonb field carries a shape while you control what is stored under it, so the key may not be a document at run time. It cannot fail, and the shape never claimed otherwise                                    |
| A `join` respects the ordering _key_ ahead of it, but rows tied on that key may interleave       | Nothing orders the duplicate rows a join produces. Wrapping the sort into a subselect to fix it would trade an ordering that holds for one the planner may discard                                                       |
| A `lookup` over a `pluck` matches on the **stored** column, so the other key need not be plucked | The correlation runs under the projection, which is also what keeps it on an index. A `map`, a `slice` or a `distinct` on the other query puts it back above, where the key must be among the fields the projection kept |

## Storing a value

| Behaviour                                                                                                                                                                                             | Detail                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NaN` and the infinities are stored in a declared number field, and every document answers them as numbers                                                                                            | JSON has no spelling for them, so a key read out of a document that an earlier `map` built answers `null` for one                                                                                                                                                           |
| A `Date` written under an _undeclared_ key loses its type                                                                                                                                             | It reads back as PostgreSQL's `timestamptz` text form rather than as a `Date`. Declare the field to keep the type                                                                                                                                                           |
| A declared field set to `null` holds SQL NULL, which **a read of the whole document answers as `null`**, as it does a field never written; an _undeclared_ key set to `null` holds a stored JSON null | A typed column cannot represent the difference between a stored null and an absent value, and `_extra` can. Setting a declared field to `null` is therefore how you remove it: `pluck`, `without`, `merge` and `hasfields` treat it as absent, and keep the undeclared null |

## Writing

| Behaviour                                                                                                  | Detail                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An `insert` argument that is an array is always a **batch**, never one document                            | This is the reading every write shares. A nested array would otherwise be stored as a document keyed by its indices                                              |
| One `insert` call caps at roughly two to four thousand documents                                           | The wire protocol caps a bind at 65535 parameters and the bind list is O(documents × columns). The driver's message names nothing useful. Batch in the caller    |
| A duplicate `_id` **within one batch** raises                                                              | PostgreSQL will not let one statement write the same row twice; picking a winner would be inventing a rule the interface does not state                          |
| A payload `_instance` is _dropped_, not written and not refused                                            | It restates where the row already is, and no write moves a row between instances. Dropping it is what lets a document be read, changed and written straight back |
| A payload `_id` is an _assertion_, so naming a different row's key answers `0`                             | It states which row you believe you addressed, and never what to write. Over a selection of many rows it is refused instead                                      |
| `update(fn)` with an _expression_ body answers rows matched, where every other write answers rows modified | The modified test cannot be spelled for that one shape without evaluating the mapper twice per row                                                               |

An `update(fn)` whose function returns an expression, such as `row.key("patch")` or `row.merge({ … })`, changes only the fields that the computed document names, as `update` with a document does. In that document:

- A field set to `null` or `undefined` becomes `null`.
- A field read from a member that the row does not hold becomes `null`, as in an object literal. The MongoDB backend keeps the stored value when `merge` reads such a member.
- A value that does not have the type of its declared field becomes `null`.
- The `_id` is ignored. The MongoDB backend refuses an `_id` that names another row.

A document that is missing, `null` or not an object changes nothing. The MongoDB backend refuses a document that is not an object.

### Writing a selection

`filter(...).delete()`, `filter(...).update(...)` and `filter(...).replace(...)` put the instance and the conditions of the selection in the `WHERE` clause of the target row. The same writes after `getAll(...)` and `between(...)` do too. When another transaction changes a selected row first, the write waits for that transaction, then PostgreSQL checks the conditions again. The write leaves a row that no longer meets them as the other transaction left it, and the count leaves it out.

With `slice`, the write picks its rows before it waits. It leaves a picked row that no longer meets the conditions before or after the `slice`, and no other row takes its place. The order is not checked again.

A write after a `slice` that can select more than 100 rows, or that names no count, runs as two statements on a table that this module manages. The first statement reads the keys of the rows into the memory of the process, and the second writes those rows. To write millions of rows, select them with conditions alone, or call the write once per batch.

## Atomic single-record mutations

`table.atomicMutation(id, request)` implements the atomic contract of `@antelopejs/interface-database`, in the range that the README compatibility table lists. `pnpm test` runs the interface's shared conformance suite against a real PostgreSQL, beside this module's own SQL, row-lock, storage, and fault tests.

The adapter puts the instance, the identity, and the revision or scalar equality condition directly in the `WHERE` clause of the target row. It uses `RETURNING` to tell `applied` from `not-applied`. PostgreSQL checks those conditions again after a competing writer releases its row lock. For `filter(...).update(...)` and `filter(...).delete()`, see [Writing a selection](#writing-a-selection).

A revision update replaces the supplied top-level fields and writes the new revision in the same statement. It never upserts or retries. A validation failure or a definitive PostgreSQL error response throws. Any other dispatch failure returns `unknown`, including a lost acknowledgement after commit. Callers must reconcile an `unknown` outcome and must not treat it as a failed match.

An absent-only `{ kind: "missing" }` revision condition works on undeclared fields stored in `_extra`. It does not match a JSON null or an absent record. A declared SQL column cannot tell an absent field from null, so the adapter refuses a missing-revision bootstrap there. String revision conditions work on declared `text` columns and on undeclared fields. Raw inserts, reads, and filters keep undeclared revision tokens.

`deleteIfEqual` compares one scalar field and gives no revision or no-ABA guarantee. Date comparisons use the adapter's native typed-value conversion. Every variant requires one instance, refuses `CROSS_INSTANCE`, and protects the identity and the fields that the adapter owns. Do not reuse immutable record IDs or revision tokens across record incarnations.

## Matching text

| Behaviour                                | Detail                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `match` uses PostgreSQL's regex engine   | A literal pattern's `\b`, `\B` and unescaped `.` are translated to match JavaScript's meaning. Named capture groups and `\p{…}` raise rather than misbehaving quietly |
| Only a **literal** pattern is translated | A pattern computed from a value is bound as a parameter, and no compiler here has its text to rewrite. Write the pattern out to get the JavaScript reading            |

## Coming from another backend

|                                     |                                                                                                                                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `avg` of an empty stream            | `null` here and in the MongoDB backend; RethinkDB raises. `sum` of nothing is `0`                                                                                                                                    |
| `nth` past the end                  | `null`, which is what the interface declares. RethinkDB raises and MongoDB answers `undefined`                                                                                                                       |
| `hasfields` on a present non-object | `false`. Both other backends raise                                                                                                                                                                                   |
| `filter(…).slice(0, 5).delete()`    | Deletes five rows. The MongoDB backend discards the sort and limit and deletes every match                                                                                                                           |
| A schema declaring `_id` as a field | Accepted, as `string` and no other type. It adds no column: the key column already stores it, and the declaration is dropped from the shape. Schemas written against the document-store backends commonly declare it |
