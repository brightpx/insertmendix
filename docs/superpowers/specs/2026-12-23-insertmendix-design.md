# Design: insertmendix - a UI for generating Mendix ids and inserting data

Date: 2026-12-23
Status: draft for approval

## Intent

Data migration into a Mendix application is slow when every row goes through the
Mendix runtime. `insertmendix` is a local web app that lets a user connect to a
Mendix application's database, pick an entity, fill rows in a table, generate valid
Mendix object ids, and either insert the rows directly into the Mendix database or
stage them in a separate database and import them with `mxcli import from`.

## Goals

1. Connect to a Mendix app database on **PostgreSQL** or **SQL Server** (user enters the connection; nothing is read from an `.mpr` for the direct path).
2. List entities from the database's own metadata (`mendixsystem$entity`), and their attributes/associations from `mendixsystem$attribute` / `mendixsystem$association`.
3. Let the user enter data in an editable table: add a row, add N empty rows, edit, delete.
4. Generate Mendix ids with the real formula and advance the entity's sequence safely.
5. Two insert paths:
   - **Direct**: build and execute the INSERTs against the Mendix database in one transaction (ids + sequence + `mxobjectversion`).
   - **Staging + mxcli**: write the rows to a staging database, then run `mxcli import from` into the Mendix app (mxcli generates ids/sequence for this path).
6. Show the generated SQL / MDL script before anything runs; export it.
7. **Patch a table** (owner request, 2026-12-23): scan an entity table for structurally invalid ids (decoded short_id differs from the entity's registered short_id, duplicate ids, out-of-range values) and repair them - assigning new ids and rewriting every association reference to the old id in the same transaction.
8. **Patch SQL** (owner request, 2026-12-23): upload a `.sql` file of INSERT statements, validate the Mendix ids it carries against the connected database, and return a corrected file - one consistent old→new mapping per object, every reference column rewritten, and the sequence advance appended so the file is safe to run.
9. Works fully offline on the owner's machine.

## Non-goals

- Not a general SQL client or a Mendix model editor.
- Not a replacement for the Mendix deployment tooling; no schema changes in the Mendix database.
- No editing of Mendix system tables other than advancing `mendixsystem$entityidentifier.object_sequence` (the documented id mechanism).
- No authentication/multi-user for v1: a single local user.

## Anti-goals (a failure even if it runs)

- Silently inserting rows that collide with runtime-generated ids.
- Advancing the sequence without the rows landing (or the reverse) - the two must be one transaction.
- Storing connection passwords in plain text in the repo.

## Constraints

- Node stack (owner's choice): Node backend + React frontend, TypeScript.
- Runs on Windows 11; no Docker is installed on the owner's machine.
- The Mendix id layout and the metadata tables were verified on this project's database (see below).

## Owner decisions

- Where it lives: `D:/insertmendix`.
- Stack: Node.
- Target: a Mendix app on PostgreSQL or SQL Server, connection entered by the user, entities in a dropdown.
- Data entry: the user types rows (or creates N empty rows).
- Both paths: direct DB insert, and staging DB then `mxcli import from`.

## The Mendix id system (verified)

Every Mendix object id is a signed 64-bit integer:

```
id = (short_id << 48) | (sequence_number << 7) | random_7bits
```

- `short_id` (16 bits) and `object_sequence` (41 bits, the next free number) come from
  `mendixsystem$entityidentifier` joined to `mendixsystem$entity` by `id`.
- `random_7bits` is 0-127, fresh per row.
- Decoding a real id from this project: `26740122787512798` = short_id 95, sequence 3,
  random 94.
- After inserting N rows the entity's `object_sequence` must be advanced by N, in the
  same transaction as the inserts, or the running runtime will reuse the ids.
- Associations are stored either as a column on the owner table or as a junction
  table; `mendixsystem$association.storage_format` says which (`1` = column,
  `2` = junction).
- If the table has `mxobjectversion`, every inserted row needs `1`.

## Architecture

```
insertmendix/
  docs/                     design, plan, findings
  backend/                  Node + TypeScript (Express)
    src/db/                 pg and mssql connection factories
    src/metadata/           read mendixsystem$* and INFORMATION_SCHEMA
    src/ids/                encode/decode ids, sequence read + advance
    src/sql/                dialect-aware INSERT builder
    src/staging/            staging table create + insert
    src/mxcli/              build and run the import MDL
    src/api/                REST routes
  frontend/                 React + TypeScript + Vite
  package.json              workspace scripts
  README.md
```

### Backend

- **Express** with TypeScript, `pg` and `mssql` drivers.
- Connections are per request/session, held in memory, never logged; the API
  receives them in a request body and never writes them to disk.
- Metadata queries (both dialects):
  - `mendixsystem$entity` (entity_name, table_name)
  - `mendixsystem$attribute` (attribute_name, column_name, type, length)
  - `mendixsystem$association` (association_name, table_name, parent/child column names, storage_format)
  - `mendixsystem$entityidentifier` (short_id, object_sequence)
- Dialect matrix:

  | Concern | PostgreSQL | SQL Server |
  |---|---|---|
  | Identifiers | `"schema"."table"` | `[dbo].[table]` |
  | Sequence read | `nextval(...)` or read+set `object_sequence` | `NEXT VALUE FOR` / read+set |
  | Booleans | `true/false` | `1/0` (bit) |
  | Dates | `timestamp` | `datetime2` |

  v1 does not consume a database sequence: it reads `object_sequence`, computes the
  ids, inserts, and writes `object_sequence + N` back - one transaction.

### API

```
POST /api/connect            { dialect, host, port, database, user, password, schema? } -> { ok, entities[] }
GET  /api/entities           the connected DB's entities
GET  /api/entities/:name     attributes, associations, next ids (short_id, object_sequence)
POST /api/ids/preview       { entity, rows } -> ids for the rows (no writes)
POST /api/insert           { entity, rows, mode: 'direct' } -> executes in one transaction
POST /api/stage            { staging: {dialect, ...}, entity, rows } -> creates the staging table and inserts
POST /api/mxcli/script     { staging, entity, mendixEntity, projectPath } -> the MDL text
POST /api/mxcli/run        same body -> runs `mxcli exec ... -p project.mpr`
POST /api/sql/preview      { entity, rows, dialect } -> the SQL text
POST /api/patch/preview   { entity } -> { checked, invalid: [{ id, problems[], newId }] }   // read-only
POST /api/patch/run       { entity, confirmDatabaseName } -> { patched }                      // one transaction
POST /api/sql/patch       { sql } -> { patchedSql, mapping: [{ entity, oldId, newId }], unparsed }  // read-only on the DB
POST /api/sql/patch/run   { sql, confirmDatabaseName } -> { executed }                         // optional execute
```

### Patch SQL semantics

The uploaded text is tokenized statement by statement. Only `INSERT INTO <table>
(<columns>) VALUES (...)` statements targeting a known Mendix table are rewritten;
everything else is passed through unchanged and counted as `unparsed`.

For each inserted row: the `id` column is validated like the table patch (decode,
registered short_id, duplicates across the whole file and against rows already in
the database). Each distinct invalid object gets one new id from its entity's
sequence, and every later statement that references that object - association
columns, junction tables, and the row's own id - is rewritten with the same value.
The returned file ends with the `object_sequence` update statements so running it
later cannot collide with the runtime.

`/api/sql/patch` never writes to the database; `/api/sql/patch/run` executes the
patched statements in one transaction after the typed database-name confirmation.

### Patch table semantics

For every row of the entity table: decode the id and flag it when
`shortId != the entity's mendixsystem$entityidentifier.short_id`, when it is a
duplicate of an earlier row, or when the value cannot be decoded at all. For each
flagged row, allocate `newId = (short_id << 48) | (nextSequence << 7) | random`
from the entity's sequence, then update, in one transaction:

- the row's own `id`;
- every reference discovered from `mendixsystem$association`: for column storage the
  referencing column on the parent or child table, for junction storage both
  columns of the junction table;
- the known system references (`owner`, `changedBy` when the patched entity is
  `System.User`-like, e.g. `account`).

Afterwards `object_sequence` is set above the highest sequence in use. The preview
is read-only; the run requires the typed database name. Rows are never deleted.

### Frontend

One page, three panels:
1. **Connection** - dialect select (PostgreSQL / SQL Server), host, port, database, user, password, optional schema; "Connect" loads the entity dropdown.
2. **Rows** - entity dropdown (with its attributes as typed columns: text, number, boolean, date, enumeration as a select), an editable table with "Add row", "Add N empty rows", delete row, and an id column that fills from the preview.
3. **Insert** - tab "Direct": SQL preview + "Execute"; tab "mxcli": staging connection, "Stage rows", the generated MDL, "Run mxcli".

### Safety rules

- Metadata reads are read-only; the only Mendix-system write is `object_sequence`.
- Direct inserts and the sequence update run in one transaction with a confirmation.
- Identifiers come only from metadata, never from user text; values are parameters.
- The generated SQL is always shown before execution.
- Passwords live only in the tab's memory (a note in the README says so).

## Testing

- Unit tests (no DB needed): id encode/decode against known values (`26740122787512798` → 95/3/94), the SQL builder per dialect (quoting, booleans, dates, `mxobjectversion`), the MDL generator, and row-to-column mapping.
- DB integration paths are behind interfaces with fakes in tests; a manual smoke test against a real PostgreSQL/SQL Server is the owner's step (no Docker on the machine).

## Builder-check resolutions (my calls)

The design was read by a fresh builder; these are the questions it raised, settled here:

1. **The Mendix app must be stopped for a direct insert.** The runtime allocates from the same `object_sequence`; the UI shows this as a required precondition and the insert confirmation repeats it. (No reliable "is it running" probe exists, so it is a stated constraint, not a detection.)
2. **Inheritance chains are out of scope in v1.** Entities whose `superentity_id` is not null (specializations) are listed but disabled with the reason "specialization - insert across its whole chain is not supported yet". The entity picker keeps its promise by showing the reason.
3. **Mendix-managed columns.** `created_date`/`changed_date` = insert time; `owner`/`changed_by` = a "System user id" field that defaults to the first ADMIN account id read from the database (editable); `mxobjectversion` = 1 when the column exists; AutoNumber attributes take values from `mendixsystem$sequence.start_value` and advance it in the same transaction; unsupported attribute types (binary, hash string) render disabled, and an entity that requires one is marked unsupported rather than inserted wrongly.
4. **Enumeration options** come from the distinct existing values in the column (`SELECT DISTINCT`) plus free text - the direct path never reads the `.mpr`.
5. **Target environment**: the tool does not try to detect production. Executing requires typing the database name to confirm, and the running-app warning above is always shown. The owner uses it on dev/test databases.
6. **The preview is advisory.** Ids are recomputed from a fresh sequence read inside the insert transaction; the result panel shows exactly what was written, and the UI labels the preview as advisory.

Also settled: staging is a PostgreSQL or SQL Server database the user configures (mxcli can read both); the local default is the SQL Server database `insertmendix_staging` created on the owner's test instance (2026-12-23); associations are editable in v1 as a target-id column per association (the id helper of the target entity can be used to fill it) - junction-table associations are displayed read-only with a note.
