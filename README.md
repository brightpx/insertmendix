# insertmendix

A local web app for generating Mendix object ids and inserting data into a Mendix
application's database - either directly (one transaction with the sequence
advance) or by staging the rows and importing them with `mxcli import from`.

It connects to a Mendix app database on **PostgreSQL** or **SQL Server**, lists the
entities from the database's own metadata (`mendixsystem$*`), lets you type rows in
an editable table, and shows the generated SQL/MDL before anything runs.

## Requirements

- Windows 11 (or any OS with the toolchain), Node 24 / npm 11
- A Mendix app database (PostgreSQL or SQL Server) to connect to
- `mxcli` only for the staging + import path

## Getting started

```powershell
npm install
npm run dev
```

- Backend: http://localhost:4000 (`GET /api/health` → `{ "status": "UP" }`)
- Frontend: the Vite dev server, which proxies `/api` to the backend

## The two insert paths

Both paths start the same way: connect to the Mendix database, pick an entity and
fill rows in the editable table.

### Direct insert

The insert panel's **Direct** tab shows the SQL that would run (advisory: the ids
are recomputed from a fresh sequence read inside the transaction), asks for the
system user id used for `owner`/`changed_by` columns, and requires the connected
database's name to be typed exactly before **Execute** turns on.

The rows, their ids and the `object_sequence` advance are written in one
transaction. **Stop the Mendix app before a direct insert** - the runtime allocates
ids from the same `object_sequence`, so inserting while it runs risks id collisions.

### Staging + mxcli

The **mxcli** tab:

1. Fill in the staging database connection (PostgreSQL or SQL Server, the same
   fields as the main connection).
2. **Stage rows** - the staging table is (re)created and the rows written into it.
3. **Show script** - the generated `import from` MDL, shown read-only before it runs.
4. **Run mxcli** - executes the script against the Mendix project (`.mpr`); on this
   path mxcli generates the ids and advances the sequence.

### Patch table

The **Patch table** panel scans the selected entity's table for structurally
invalid Mendix ids - a short id that differs from the entity's registered one,
duplicates, values that cannot be decoded - and lists each one with the id it
would assign. Nothing is written by the scan.

After typing the connected database's name, **Execute** rewrites those ids and
every reference to them (association columns, junction tables and the system
account columns for account-like entities) in one transaction, and leaves
`object_sequence` above the highest sequence in use. No row is deleted.

**Stop the Mendix app before patching** - the runtime allocates ids from the same
`object_sequence`.

**Foreign keys limit what can be patched.** Mendix creates foreign-key constraints
between association columns and entity ids. A patch needs an intermediate state SQL
Server rejects: the old id cannot disappear while children still reference it, and
children cannot point at the new id before it exists. Patching an id that a foreign
key references therefore fails with a "referenced by a foreign key" message and the
whole patch is rolled back - nothing is half-written. Temporarily disabling
constraints is deliberately not done.

Entities that are specializations, or that have specializations, are refused: their
ids are shared across the inheritance chain's references, which a single entity's
patch cannot rewrite safely.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Backend (tsx watch) and frontend (Vite) together |
| `npm test` | Tests in every workspace |
| `npm run build` | Type-check/build every workspace |

Per workspace: `npm run dev -w backend`, `npm test -w backend`, `npm run build -w frontend`, ...

## Testing

- `npm test` (or `npm test -w backend` / `npm test -w frontend`) runs the unit tests:
  Vitest on the backend, Vitest + jsdom + Testing Library on the frontend.
- The SQL Server integration suites are **opt-in**: they read the connection from the
  git-ignored `.env` at the repository root (unprefixed keys `host`, `port`,
  `database`, `authentication`, `username`, `password`) and skip cleanly when it is
  absent. They are read-only against the Mendix test database, except the staging
  test, which creates and replaces its own staging table.

## Project layout

```
backend/    Express + TypeScript API (database connectors, ids, SQL builder, routes)
frontend/   React + TypeScript + Vite UI
docs/       Design and implementation plans
```

## Safety notes

- **Stop the Mendix app before a direct insert.** The runtime allocates ids from the
  same `object_sequence`, so inserting while it runs risks id collisions.
- **Connection credentials are kept in memory only.** They are sent to the local
  backend in the request body and are never written to disk or logged (the `.env`
  used by the integration tests is git-ignored and never leaves the machine).
- The generated SQL/MDL is always shown before anything executes.
