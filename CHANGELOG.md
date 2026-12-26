# Changelog

## v0.4.15

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.14...v0.4.15)

### 🔥 Performance

- **includes:** Match a value against a constant list of its type with = ANY ([#191](https://github.com/AntelopeJS/postgres/pull/191))

### 🩹 Fixes

- **delete:** Keep the conditions of a selection on the row it deletes ([#190](https://github.com/AntelopeJS/postgres/pull/190))
- **insert:** Build a json value of more than 50 keys in several calls ([#192](https://github.com/AntelopeJS/postgres/pull/192))
- **update:** Keep the conditions of a selection on the row it updates ([#193](https://github.com/AntelopeJS/postgres/pull/193))
- **external:** Read the keys of a slice once, and check a filter after it again ([#195](https://github.com/AntelopeJS/postgres/pull/195))
- **writes:** Check a filter after a slice again on the row it writes ([#196](https://github.com/AntelopeJS/postgres/pull/196))
- **external:** Read the keys of a slice once for a composite key ([#197](https://github.com/AntelopeJS/postgres/pull/197))
- **external:** Decode the composite keys of a getAll once per statement ([#198](https://github.com/AntelopeJS/postgres/pull/198))
- **feeds:** Open the change listener like the pool, and give the log functions their own search_path ([#200](https://github.com/AntelopeJS/postgres/pull/200))

### 🏡 Chore

- **deps:** Update antelopejs packages ([#199](https://github.com/AntelopeJS/postgres/pull/199))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.14

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.13...v0.4.14)

### 🚀 Enhancements

- **schema:** Answer waitForIndexes once the indexes are built ([#189](https://github.com/AntelopeJS/postgres/pull/189))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.13

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.12...v0.4.13)

### 🚀 Enhancements

- Event store: logs and events in an opt-in database ([#186](https://github.com/AntelopeJS/postgres/pull/186))

### 🏡 Chore

- **reaper:** Stop exporting StopReaper ([#183](https://github.com/AntelopeJS/postgres/pull/183))
- **deps:** Update antelopejs packages ([#184](https://github.com/AntelopeJS/postgres/pull/184))
- **deps:** Update non-major dependencies ([#169](https://github.com/AntelopeJS/postgres/pull/169))

### ❤️ Contributors

- Antony Rizzitelli

### Upgrade notes

- `update(fn)` keeps the fields that a computed document does not name ([#172](https://github.com/AntelopeJS/postgres/pull/172)). Up to 0.4.12, when the function returned a document that the database computes, the update set every declared field that the document did not name to `NULL`, and removed every such undeclared field. A document that the row did not hold emptied the whole row.
- **Look for rows that an earlier version damaged.** This release does not repair them. Search your code for `update` calls whose function returns anything other than an object literal, such as `update((row) => row.key("patch"))`, `update((row) => row.key("patch").default({ … }))` or `update((row) => ValueProxy.constant({ … }).merge({ … }))`. In the tables that they write, look for rows whose other fields are `NULL` or missing.
- These writes were not affected: `update` with a document, `update((row) => ({ … }))`, `update((row) => row.merge({ … }))`, `insert` with or without `conflict`, `replace`, `atomicMutation`, and every write in external mode.
- A computed document now writes a field set to `undefined` as `null`, as `@antelopejs/mongodb` does. Before, `update((row) => row.merge({ note: undefined }))` kept the stored `note`.
- The new `update(fn)` needs no change in code, module config or stored data.
- A sum of decimals in a `group` that follows a `map` can differ from the one of 0.4.12 in its last digits, by at most 8 parts in 10^15, because PostgreSQL now adds the rows in parallel ([#174](https://github.com/AntelopeJS/postgres/pull/174)). The same holds for a sum with integers past 2^53.
- A schema definition that alters a table now waits for the index builds that run on that table, and the queries of that definition wait with it ([#175](https://github.com/AntelopeJS/postgres/pull/175)). A process on an earlier version does not take this lock, so the deadlock can still happen during a rolling deploy, while such a process builds an index.
- Processes that start together now all start ([#176](https://github.com/AntelopeJS/postgres/pull/176)). They take turns on a lock that earlier versions do not take, so a process that starts beside one of an earlier version can still fail.

## v0.4.12

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.11...v0.4.12)

### 🔥 Performance

- **lookup:** Find the rows of an array key through the index ([#178](https://github.com/AntelopeJS/postgres/pull/178))
- **feeds:** Advance a quiet feed's watermark past rows it does not watch ([#179](https://github.com/AntelopeJS/postgres/pull/179))

### 🩹 Fixes

- **feeds:** Deliver every event of overlapping transactions ([#180](https://github.com/AntelopeJS/postgres/pull/180))

### 📦 Build

- Compile with TypeScript 7 and stop publishing the compiled tests ([#177](https://github.com/AntelopeJS/postgres/pull/177))

### 🏡 Chore

- **deps:** Update dependency @antelopejs/tooling-configs to v0.11.12 ([#171](https://github.com/AntelopeJS/postgres/pull/171))

### ❤️ Contributors

- Antony Rizzitelli

### Upgrade notes

- `lookup` on an array local key now finds its rows through the index over the other key when that key is a text column, `_id` included. The rows it matches are the same. The order of the elements in the looked-up array was never guaranteed, and it can change with this release. A caller that needs an order must sort the array itself.
- A change feed no longer loses events when transactions that write the same instance overlap. It could deliver the events of one transaction, then skip those of another that had written earlier and committed later. The same happened to a transaction that was open when the feed opened. A feed now delivers every committed event once. Two things change for a consumer. When a transaction writes first but commits last, its events can arrive after those of the transaction that committed before it, while the events of one row keep their order. An open write transaction no longer delays the events of the others. See [Change feeds](./docs/change-feeds.md#ordering).

## v0.4.11

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.10...v0.4.11)

### 🩹 Fixes

- **test:** Pass --timeout 30000 to ajs module test ([#170](https://github.com/AntelopeJS/postgres/pull/170))

### 🏡 Chore

- **deps:** Update dependency @antelopejs/tooling-configs to v0.11.9 ([#166](https://github.com/AntelopeJS/postgres/pull/166))
- **deps:** Update antelopejs packages ([#165](https://github.com/AntelopeJS/postgres/pull/165))
- **deps:** Update dependency @antelopejs/tooling-configs to v0.11.10 ([#167](https://github.com/AntelopeJS/postgres/pull/167))
- **deps:** Update dependency @types/node to ^22.20.8 ([#168](https://github.com/AntelopeJS/postgres/pull/168))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.10

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.9...v0.4.10)

### 🩹 Fixes

- Turn postgres main green (decorators ~0.6.0, index-plan seed timeout) ([#164](https://github.com/AntelopeJS/postgres/pull/164))

### 🏡 Chore

- **deps:** Update dependency @antelopejs/tooling-configs to v0.10.23 ([#160](https://github.com/AntelopeJS/postgres/pull/160))
- **deps:** Update dependency @antelopejs/core to v1.25.5 ([#159](https://github.com/AntelopeJS/postgres/pull/159))
- **deps:** Update dependency @antelopejs/tooling-configs to ~0.11.0 ([#161](https://github.com/AntelopeJS/postgres/pull/161))
- **deps:** Update dependency @antelopejs/core to ~1.26.0 ([#162](https://github.com/AntelopeJS/postgres/pull/162))
- **deps:** Update dependency @antelopejs/tooling-configs to v0.11.8 ([#163](https://github.com/AntelopeJS/postgres/pull/163))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.9

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.8...v0.4.9)

### 🩹 Fixes

- Promote work/2026-12-06-fix-the-bugs-and-gaps-found-in-the-2026-93556d1c to main ([#156](https://github.com/AntelopeJS/postgres/pull/156))
- **deps:** Depend on the stable @antelopejs/interface-database and @antelopejs/interface-database-decorators

### 📦 Build

- **deps:** Pin interface-database to 0.4.6-next.160.ge6d2fb7 ([#157](https://github.com/AntelopeJS/postgres/pull/157))

### 🏡 Chore

- **deps:** Update dependency @antelopejs/core to v1.25.3 ([#151](https://github.com/AntelopeJS/postgres/pull/151))
- **deps:** Update antelopejs tooling configs ([#152](https://github.com/AntelopeJS/postgres/pull/152))
- **deps:** Update dependency @antelopejs/interface-database-catalog to v0.1.2 ([#153](https://github.com/AntelopeJS/postgres/pull/153))
- **deps:** Update non-major dependencies ([#154](https://github.com/AntelopeJS/postgres/pull/154))

### ✅ Tests

- **database:** Cover a @Localized write to a NULL column ([#158](https://github.com/AntelopeJS/postgres/pull/158))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.8

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.7...v0.4.8)

### 📦 Build

- **deps:** Update mocha to v12 and core to 1.25.2 ([#149](https://github.com/AntelopeJS/postgres/pull/149))

### 🏡 Chore

- **deps:** Update dependency @antelopejs/tooling-configs to v0.10.19 ([#142](https://github.com/AntelopeJS/postgres/pull/142))
- **deps:** Update dependency @antelopejs/interface-database to v0.4.5 ([#150](https://github.com/AntelopeJS/postgres/pull/150))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.7

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.6...v0.4.7)

### 🩹 Fixes

- **render:** Fence a wrapped projection so the planner computes it once ([#145](https://github.com/AntelopeJS/postgres/pull/145))
- **render:** Leave a bare column projection unfenced so min and max use the index ([#148](https://github.com/AntelopeJS/postgres/pull/148))

### 📦 Build

- **deps:** Bump tooling-configs to 0.10.15 and run sync ([#139](https://github.com/AntelopeJS/postgres/pull/139))
- **deps:** Bump tooling-configs to 0.10.18 and core to 1.25.0 ([#144](https://github.com/AntelopeJS/postgres/pull/144))

### 🏡 Chore

- **deps:** Update dependency @antelopejs/core to v1.24.12 ([#140](https://github.com/AntelopeJS/postgres/pull/140))
- **deps:** Update dependency @antelopejs/tooling-configs to v0.10.16 ([#136](https://github.com/AntelopeJS/postgres/pull/136))
- **deps:** Update dependency @types/node to ^22.20.7 ([#143](https://github.com/AntelopeJS/postgres/pull/143))
- **deps:** Update dependency release-it to v21 ([#147](https://github.com/AntelopeJS/postgres/pull/147))

### ✅ Tests

- **cursors:** Fill the endings map through one options set ([#141](https://github.com/AntelopeJS/postgres/pull/141))

### ❤️ Contributors

- Antony Rizzitelli
- dada-sudo

## v0.4.6

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.5...v0.4.6)

### 🩹 Fixes

- **ci:** Start PostgreSQL on Blacksmith's Windows image ([#137](https://github.com/AntelopeJS/postgres/pull/137))

### 📦 Build

- Bump tooling-configs to 0.10.7 and add release age ([#127](https://github.com/AntelopeJS/postgres/pull/127))
- **ci:** Bump tooling-configs to 0.10.12 and run sync ([#134](https://github.com/AntelopeJS/postgres/pull/134))
- **deps:** Bump tooling-configs to 0.10.14 and run sync ([#138](https://github.com/AntelopeJS/postgres/pull/138))

### 🏡 Chore

- **deps:** Update dependency rimraf to v6.1.4 ([#125](https://github.com/AntelopeJS/postgres/pull/125))
- **deps:** Update antelopejs tooling configs ([#126](https://github.com/AntelopeJS/postgres/pull/126))
- **deps:** Update dependency @antelopejs/core to ~1.24.0 ([#128](https://github.com/AntelopeJS/postgres/pull/128))
- **deps:** Update dependency @testcontainers/postgresql to v12.2.2 ([#129](https://github.com/AntelopeJS/postgres/pull/129))
- **deps:** Update dependency @antelopejs/core to v1.24.9 ([#135](https://github.com/AntelopeJS/postgres/pull/135))
- **deps:** Update dependency @types/chai to v5 ([#130](https://github.com/AntelopeJS/postgres/pull/130))
- **deps:** Update dependency chai to v6 ([#131](https://github.com/AntelopeJS/postgres/pull/131))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.5

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.4...v0.4.5)

### 🩹 Fixes

- **deps:** Depend on the stable @antelopejs/interface-database

### 💅 Refactors

- Switch update on options.by instead of the lambda shape ([#119](https://github.com/AntelopeJS/postgres/pull/119))
- Narrow update stages with UpdatesByFunction from interface-database ([#122](https://github.com/AntelopeJS/postgres/pull/122))

### 🏡 Chore

- Adopt tooling-configs 0.10 and satisfy the comment rule ([#116](https://github.com/AntelopeJS/postgres/pull/116))
- **deps:** Update dependency @types/node to v22.20.5 ([#121](https://github.com/AntelopeJS/postgres/pull/121))
- **deps:** Update dependency oxlint-tsgolint to v7.0.2008 ([#123](https://github.com/AntelopeJS/postgres/pull/123))
- **deps:** Update dependency pg-connection-string to v2.14.1 ([#124](https://github.com/AntelopeJS/postgres/pull/124))

### ✅ Tests

- Name the wrong implementation in six test titles ([#117](https://github.com/AntelopeJS/postgres/pull/117))
- Name the wrong implementation in nine more test titles ([#118](https://github.com/AntelopeJS/postgres/pull/118))

### 🤖 CI

- Re-sync the AntelopeJS pack for the release app ([#114](https://github.com/AntelopeJS/postgres/pull/114))
- Stop forwarding the retired RELEASE_GITHUB_TOKEN ([#115](https://github.com/AntelopeJS/postgres/pull/115))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.4

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.3...v0.4.4)

### 🩹 Fixes

- **deps:** Depend on the stable @antelopejs/interface-database-catalog

### 📖 Documentation

- **external-mode:** Name the current catalog consumers ([#111](https://github.com/AntelopeJS/postgres/pull/111))

### ✅ Tests

- **external-mode:** Run the shared fewer-than-5 profile check ([#112](https://github.com/AntelopeJS/postgres/pull/112))

### 🤖 CI

- Move to trunk CI on main with the merge queue ([#110](https://github.com/AntelopeJS/postgres/pull/110))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.3

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.2...v0.4.3)

### 🩹 Fixes

- **catalog:** End an enum or integer range at values counted 5 times ([#105](https://github.com/AntelopeJS/postgres/pull/105))
- **probe:** Count the right to create tables as write access ([#106](https://github.com/AntelopeJS/postgres/pull/106))
- **catalog:** Profile a domain over an enum like an enum column ([#109](https://github.com/AntelopeJS/postgres/pull/109))

### 📦 Build

- Move to @antelopejs/tooling-configs 0.8 and the three-tier CI ([#103](https://github.com/AntelopeJS/postgres/pull/103))

### ✅ Tests

- **verify:** Journey for dotted nested reads and skill upkeep ([#107](https://github.com/AntelopeJS/postgres/pull/107))

### ❤️ Contributors

- Antony Rizzitelli

## v0.4.2

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.1...v0.4.2)

### 🚀 Enhancements

- **cursors:** Hand over one FETCH batch per ReadCursor read ([#99](https://github.com/AntelopeJS/postgres/pull/99))

### 🩹 Fixes

- **catalog:** Fold rare category values inside the query ([#102](https://github.com/AntelopeJS/postgres/pull/102))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.4.1

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.4.0...v0.4.1)

### 🚀 Enhancements

- **probe:** ⚠️  Export a connection probe; requires @antelopejs/dms 0.20.2 or later in the same project (interface-database-catalog 0.1) ([#98](https://github.com/AntelopeJS/postgres/pull/98))

### 🩹 Fixes

- **config:** Refuse a URL ssl value pg would end the process on ([#101](https://github.com/AntelopeJS/postgres/pull/101))

### 💅 Refactors

- **member:** Drop the no-unknown-parameters directive on ClassifyMember ([#96](https://github.com/AntelopeJS/postgres/pull/96))

### 📖 Documentation

- **changelog:** Upgrade notes of postgres 0.4.0 ([#95](https://github.com/AntelopeJS/postgres/pull/95))

### ✅ Tests

- Wait on what two Windows-flaky tests depend on ([#100](https://github.com/AntelopeJS/postgres/pull/100))

### 🤖 CI

- Run CI on Windows beside Linux ([#97](https://github.com/AntelopeJS/postgres/pull/97))

#### ⚠️ Breaking Changes

- **probe:** ⚠️  Export a connection probe; requires @antelopejs/dms 0.20.2 or later in the same project (interface-database-catalog 0.1) ([#98](https://github.com/AntelopeJS/postgres/pull/98))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.4.0

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.3.0...v0.4.0)

### Upgrade notes

- Implements `@antelopejs/interface-database` `>=0.4.0 <0.5.0` ([#94](https://github.com/AntelopeJS/postgres/pull/94)). A project on interface-database 0.4.0 needs this release. A project still on interface-database 0.3.x keeps postgres 0.3.x, since this release refuses to start with it.
- Nothing changes in the module config or in stored data.

### 💅 Refactors

- **result:** Read _extra through IsPlainObject instead of a cast ([#92](https://github.com/AntelopeJS/postgres/pull/92))

### 📦 Build

- **deps:** Adopt @antelopejs/interface-database 0.4.0 ([#94](https://github.com/AntelopeJS/postgres/pull/94))

### ✅ Tests

- **unit:** Drive the runtime refusals from plain-JS specs instead of @ts-expect-error ([#93](https://github.com/AntelopeJS/postgres/pull/93))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.3.0

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.8...v0.3.0)

### 🩹 Fixes

- **reads:** Read dotted names as nested paths in orderBy, lookup and indexes ([#91](https://github.com/AntelopeJS/postgres/pull/91))

### 📖 Documentation

- **readme:** Adopt the AntelopeJS framework README style ([#89](https://github.com/AntelopeJS/postgres/pull/89))
- **agents:** State the interface-database range package.json declares ([#90](https://github.com/AntelopeJS/postgres/pull/90))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.2.8

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.7...v0.2.8)

### 🔥 Performance

- **reads:** Walk declared fields with Object.keys when decoding rows ([#88](https://github.com/AntelopeJS/postgres/pull/88))

### 📦 Build

- **deps:** Bump @antelopejs/tooling-configs to 0.5.0 ([#86](https://github.com/AntelopeJS/postgres/pull/86))
- **deps:** Bump @antelopejs/tooling-configs to 0.5.1 ([#87](https://github.com/AntelopeJS/postgres/pull/87))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.2.7

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.6...v0.2.7)

### 🔥 Performance

- **test:** Run the owned and external suites concurrently ([#81](https://github.com/AntelopeJS/postgres/pull/81))
- **test:** Pull the PostgreSQL image while dist builds ([#82](https://github.com/AntelopeJS/postgres/pull/82))

### 📖 Documentation

- **storage:** Say convergence takes over an index at a name it derives ([#85](https://github.com/AntelopeJS/postgres/pull/85))

### 📦 Build

- **deps:** Bump @antelopejs/tooling-configs to 0.4.0 ([#84](https://github.com/AntelopeJS/postgres/pull/84))

### ✅ Tests

- **verify:** Add the postgres verify layer ([#83](https://github.com/AntelopeJS/postgres/pull/83))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.2.6

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.5...v0.2.6)

### 📦 Build

- **deps:** Bump @antelopejs packages to the 2026-11-06 releases ([#79](https://github.com/AntelopeJS/postgres/pull/79))
- **deps:** Bump @antelopejs packages to the 2026-11-06 releases ([#80](https://github.com/AntelopeJS/postgres/pull/80))

### 🏡 Chore

- **ci:** Remove the weekly mutation caller ([#77](https://github.com/AntelopeJS/postgres/pull/77))

### 🤖 CI

- Call ci-node.yml@v1 ([#78](https://github.com/AntelopeJS/postgres/pull/78))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.2.5

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.4...v0.2.5)

### 🏡 Chore

- Land the cleanup campaign on main ([#75](https://github.com/AntelopeJS/postgres/pull/75))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.2.4

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.3...v0.2.4)

### 📖 Documentation

- **readme:** Use one Discord invite ([#57](https://github.com/AntelopeJS/postgres/pull/57))
- **readme:** Replace em dashes in the storage and docs sections ([#62](https://github.com/AntelopeJS/postgres/pull/62))
- **github:** Send questions and ideas to Discord ([#65](https://github.com/AntelopeJS/postgres/pull/65))
- **readme:** Link the package to AntelopeJS and AntelopeJS DMS ([36ff478](https://github.com/AntelopeJS/postgres/commit/36ff478))

### 📦 Build

- **deps:** Bump @antelopejs/tooling-configs to 0.2.17 ([#39](https://github.com/AntelopeJS/postgres/pull/39))

### 🏡 Chore

- **package:** Say that the module serves existing databases ([#58](https://github.com/AntelopeJS/postgres/pull/58))

### ❤️ Contributors

- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.2.3

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.2...v0.2.3)

### 🚀 Enhancements

- **external:** Start without a connection in development when it fails ([#36](https://github.com/AntelopeJS/postgres/pull/36))

### 🩹 Fixes

- **package:** Cap the implemented interface-database-catalog range ([#28](https://github.com/AntelopeJS/postgres/pull/28))

### 💅 Refactors

- **test:** Upgrade the guardrail pack and bring the test rules to zero ([#30](https://github.com/AntelopeJS/postgres/pull/30))
- Drop the redundant formatter ignore and the knip config comments ([#31](https://github.com/AntelopeJS/postgres/pull/31))
- **types:** Remove type assertions and widened types, rename the shape vocabulary ([#33](https://github.com/AntelopeJS/postgres/pull/33))
- Split the oversize modules and specs, bring function size to zero ([#34](https://github.com/AntelopeJS/postgres/pull/34))
- Clear the residual ratchet findings ([#37](https://github.com/AntelopeJS/postgres/pull/37))

### 📖 Documentation

- **changelog:** Upgrade notes of postgres 0.2.2 ([#25](https://github.com/AntelopeJS/postgres/pull/25))

### 📦 Build

- **deps:** Adopt @antelopejs/interface-database 0.2.0 ([#35](https://github.com/AntelopeJS/postgres/pull/35))

### 🏡 Chore

- Adopt the guardrail pack from tooling-configs 0.2.0 ([#26](https://github.com/AntelopeJS/postgres/pull/26))
- Configure Renovate with the shared preset ([#27](https://github.com/AntelopeJS/postgres/pull/27))

### 🤖 CI

- Test on every Node major the engines range allows ([#29](https://github.com/AntelopeJS/postgres/pull/29))

### ❤️ Contributors

- Thomas ([@Thomasims](http://github.com/Thomasims))
- Antony Rizzitelli ([@Upd4ting](http://github.com/Upd4ting))

## v0.2.2

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.1...v0.2.2)

### Upgrade notes

- Implements `@antelopejs/interface-database` `>=0.1.11 <0.2.0` (unique indexes and `DuplicateKeyError`) ([#24](https://github.com/AntelopeJS/postgres/pull/24)).
- `unique: true` creates the instance-led btree index `UNIQUE` (unique per instance); the `crossInstance` `__g` companion never is. `unique` together with `multi` (GIN) is refused at registration.
- Flipping `unique` rebuilds the index through the `__next` swap. Non-unique index signatures are unchanged, so existing indexes are not rebuilt.
- **Behavior change:** SQLSTATE 23505 on managed-table writes now throws `DuplicateKeyError` with the declared index name and fields, or `("_id", ["_id"])` for the primary key. Other violations are rethrown unchanged; external mode keeps `ExternalWriteError`.
- Writes to a schema declaring a unique index wait for that index to be built. Adding `unique` over rows that already share a key fails the rebuild (logged) and the old index keeps serving.

### 🚀 Enhancements

- **database:** Unique indexes and DuplicateKeyError ([#24](https://github.com/AntelopeJS/postgres/pull/24))

### ❤️ Contributors

- Antony Rizzitelli <rizzitelli.antony@pm.me>

## v0.2.1

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.2.0...v0.2.1)

### 🚀 Enhancements

- **external:** Describe and profile the database through interface-database-catalog ([#19](https://github.com/AntelopeJS/postgres/pull/19))
- **external:** Sample a few rows of a relation through the catalog ([#23](https://github.com/AntelopeJS/postgres/pull/23))

### 🤖 CI

- Add a checks job aggregating the node matrix ([#22](https://github.com/AntelopeJS/postgres/pull/22))

### ❤️ Contributors

- Thomas 
- Antony Rizzitelli <rizzitelli.antony@pm.me>

## v0.2.0

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.1.4...v0.2.0)

### 🚀 Enhancements

- ⚠️  Publish as @antelopejs/postgres on public npm ([#21](https://github.com/AntelopeJS/postgres/pull/21))

### 📖 Documentation

- Streamline agent guidance and preserve repository contracts ([#20](https://github.com/AntelopeJS/postgres/pull/20))

#### ⚠️ Breaking Changes

- ⚠️  Publish as @antelopejs/postgres on public npm ([#21](https://github.com/AntelopeJS/postgres/pull/21))

### ❤️ Contributors

- Antony Rizzitelli <rizzitelli.antony@pm.me>

## v0.1.4

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.1.3...v0.1.4)

### 🚀 Enhancements

- External mode ([#18](https://github.com/AntelopeJS/postgres/pull/18))

### 📖 Documentation

- Fix the outdated CLI commands in the README ([#16](https://github.com/AntelopeJS/postgres/pull/16))

### ❤️ Contributors

- Thomas ([@Thomasims](http://github.com/Thomasims))
- Antony Rizzitelli <rizzitelli.antony@pm.me>

## v0.1.3

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.1.2...v0.1.3)

### 🚀 Enhancements

- **indexes:** Add crossInstance indexes and build them concurrently ([#14](https://github.com/AntelopeJS/postgres/pull/14))

### 🩹 Fixes

- **deps:** Align interface packages with the current interface-core line ([#11](https://github.com/AntelopeJS/postgres/pull/11))

### 🏡 Chore

- Remove .git-blame-ignore-revs ([#9](https://github.com/AntelopeJS/postgres/pull/9))

### 🤖 CI

- Use shared private release workflow ([#8](https://github.com/AntelopeJS/postgres/pull/8))
- **release:** Release next from a dedicated branch and restore requireCommits ([#10](https://github.com/AntelopeJS/postgres/pull/10))
- **release:** Reference the shared release workflows through v1 ([#12](https://github.com/AntelopeJS/postgres/pull/12))
- Pin the antelope core locally instead of installing it globally ([#13](https://github.com/AntelopeJS/postgres/pull/13))

### ❤️ Contributors

- Antony Rizzitelli <rizzitelli.antony@pm.me>

## v0.1.2

[compare changes](https://github.com/AntelopeJS/postgres/compare/v0.1.1...v0.1.2)

### 🩹 Fixes

- **value:** Bind a list of constants as one parameter, not one argument each ([#6](https://github.com/AntelopeJS/postgres/pull/6))
- **types:** An empty shape is not an unknown one, so a merge keeps what it knows ([#7](https://github.com/AntelopeJS/postgres/pull/7))

### ❤️ Contributors

- Fabrice Cst <fabrice@altab.be>

## v0.1.1

### 🚀 Enhancements

- Scaffold PostgreSQL database backend ([25d1a84](https://github.com/AntelopeJS/postgres/commit/25d1a84))
- **query:** Add type and value model ([439ce1e](https://github.com/AntelopeJS/postgres/commit/439ce1e))
- **schema:** Converge DDL and add instance lifecycle ([d4e50e5](https://github.com/AntelopeJS/postgres/commit/d4e50e5))
- **query:** Compile every ValueProxy expression stage ([45a4f57](https://github.com/AntelopeJS/postgres/commit/45a4f57))
- **query:** Build the relation and read pipeline ([de47bbe](https://github.com/AntelopeJS/postgres/commit/de47bbe))
- **query:** Select rows by key and close the write path ([781e98e](https://github.com/AntelopeJS/postgres/commit/781e98e))
- **query:** Join, lookup and a query used as a value ([dd71d8c](https://github.com/AntelopeJS/postgres/commit/dd71d8c))
- **query:** Group and its sub-stream aggregates ([19eb6f4](https://github.com/AntelopeJS/postgres/commit/19eb6f4))
- **query:** Cursors, and the last scaffold error ([0fc7250](https://github.com/AntelopeJS/postgres/commit/0fc7250))
- **changes:** The change log, its triggers and the reaper ([1d44791](https://github.com/AntelopeJS/postgres/commit/1d44791))
- **changes:** The feed registry, its watermark and the three endings ([e9a198d](https://github.com/AntelopeJS/postgres/commit/e9a198d))
- **changes:** The stages, compiled against a logged event ([702268e](https://github.com/AntelopeJS/postgres/commit/702268e))
- Report the conditions the adapter used to pass over in silence ([aaded20](https://github.com/AntelopeJS/postgres/commit/aaded20))
- **database:** Add atomic single-record mutations ([#4](https://github.com/AntelopeJS/postgres/pull/4))

### 🩹 Fixes

- **query:** Harden the type and value model ([3dec954](https://github.com/AntelopeJS/postgres/commit/3dec954))
- **query:** Read a payload's `_id` as an assertion, not an error ([ed82167](https://github.com/AntelopeJS/postgres/commit/ed82167))
- **query:** Read a payload's null `_id` as no key supplied ([252cca5](https://github.com/AntelopeJS/postgres/commit/252cca5))
- **query:** Close the design review's semantic and structural findings ([da1ccfe](https://github.com/AntelopeJS/postgres/commit/da1ccfe))
- **query:** Settle the eight decisions the design review left open ([412b7e5](https://github.com/AntelopeJS/postgres/commit/412b7e5))
- Four defects on paths the conformance suite cannot reach ([3f26c1a](https://github.com/AntelopeJS/postgres/commit/3f26c1a))
- **changes:** Six defects the conformance suite cannot reach ([e92d0a5](https://github.com/AntelopeJS/postgres/commit/e92d0a5))
- Three gaps between the adapter and the document contract ([7b928bb](https://github.com/AntelopeJS/postgres/commit/7b928bb))
- **lookup:** Correlate under a plucked projection, so the other key keeps its index ([#3](https://github.com/AntelopeJS/postgres/pull/3))
- **release:** Publish postgres to the AntelopeJS private registry ([#5](https://github.com/AntelopeJS/postgres/pull/5))

### 💅 Refactors

- Cap private TSDoc at two lines and drop unresolvable citations ([bac0daa](https://github.com/AntelopeJS/postgres/commit/bac0daa))

### 📖 Documentation

- The README as the whole caller-facing contract ([13dd199](https://github.com/AntelopeJS/postgres/commit/13dd199))
- Split the README's reference material into docs/ ([9df0888](https://github.com/AntelopeJS/postgres/commit/9df0888))
- Publish the behaviour, refusals and feed detail that lived in source ([fef09ff](https://github.com/AntelopeJS/postgres/commit/fef09ff))

### 🏡 Chore

- Replace Biome with oxlint, oxfmt and Knip ([#2](https://github.com/AntelopeJS/postgres/pull/2))

### 🤖 CI

- Run on Node 22 and 24, since 20 cannot load the test config ([9ac2fc6](https://github.com/AntelopeJS/postgres/commit/9ac2fc6))
- Standardize npm releases ([f588cd0](https://github.com/AntelopeJS/postgres/commit/f588cd0))

### ❤️ Contributors

- Antony Rizzitelli <rizzitelli.antony@pm.me>
- Fabrice Cst <fabrice@altab.be>
- Thomas ([@Thomasims](http://github.com/Thomasims))
- Thomasims <thomas@antelopejs.com>
