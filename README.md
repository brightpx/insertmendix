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
npm start
```

- **One port:** http://127.0.0.1:4000 serves both the built frontend and the API
  (`GET /api/health` → `{ "status": "UP" }`). `npm start` builds both workspaces,
  then the backend serves `frontend/dist` on its own port.
- For a hot-reload dev loop, `npm run dev` still runs the backend on 4000 and Vite
  on 5173 (Vite proxies `/api` to the backend).

### Windows desktop app (Electron)

The same UI and API also ship as a native Windows app (`electron/` +
`electron-builder.yml`). The main process bundles the backend with esbuild
(`electron-dist/server.cjs`), starts it in-process on a random loopback port
(so it never collides with another copy or port 4000), and shows the built
frontend in a native window - no browser tab or console window needed.

```powershell
npm run electron:dev            # build + run unpacked from source
npm run electron:pack           # build release\win-unpacked\insertmendix.exe
npm run electron:build          # build installer + portable exe in release\
npm run electron:smoke          # launch source Electron app and probe /api/health + UI
npm run electron:smoke:packaged # same probe against release\win-unpacked\insertmendix.exe
```

`electron:build` writes two artifacts under `release\`:

- `insertmendix Setup 0.1.0.exe` - NSIS installer (choose directory, desktop and
  Start Menu shortcuts)
- `insertmendix 0.1.0.exe` - portable single-file exe (extracts to temp on run)

Notes:

- Saved connections live in the per-user data folder
  (`%APPDATA%\insertmendix\connections.json`), separate from the browser/exe
  version's `data/connections.json` (the packaged Electron app's own data folder).
  The local `data/connections.json` is copied into the build during `npm run
  electron:build` (as `electron-dist/seed-connections.json`, never committed) and
  seeded into that folder on first launch when no connections file exists yet;
  existing user data is never overwritten.
- Export CSV/Excel opens a native save dialog defaulting to Downloads; `.sql`
  uploads use the native file picker. `mxcli` still has to be on `PATH` for the
  staging import path.
- The app icon is `electron-assets/icon.ico` (generated from `icon.png`), also used
  as the favicon.

## Feature inventory (v1)

### Connect and entities

- A midnight-themed **Add connection** form for a Mendix application database:
  dialect (PostgreSQL or SQL Server), host, port, database, user, password, and an
  optional schema (PostgreSQL only - it becomes the connection's `search_path`).
- **Test Connection** proves the settings reach the database without opening a
  session; **Connect** opens the session. The form is a popup once connected - the
  sidebar's **+ Add connection** button opens it again.
- Connections are **saved automatically** after a successful test or connect and
  listed in the left sidebar, marked **Connected** while active. Each entry can be
  edited (replacing the saved entry), connected immediately, or deleted. The
  current-database chip in the topbar is also a dropdown: click it and pick any
  saved connection to connect to it without opening the sidebar. They are
  stored in the backend's JSON file `data/connections.json` (git-ignored), so
  they survive reloads and changing the port/origin. Any older browser
  `localStorage` list is migrated into the file automatically on first load.
- The entity list is read from the database's own metadata
  (`mendixsystem$entity`), never typed by the user. Every table is listed in the
  left sidebar with a **Search tables** box (matches entity or physical table
  name); clicking one selects it to work with. Specializations are listed but
  disabled with the reason "specialization - not supported yet".
- The connection popup starts closed (a page refresh never pops it up), closes
  with Cancel, the × button, clicking the backdrop or Escape, and opens from
  **+ Add connection** in the sidebar.
- Refreshing keeps the active connection: the tab's session id survives in
  `sessionStorage`, so an open backend session is restored; if the backend was
  restarted, the last saved connection reconnects automatically. A session that
  disappears while the page is open clears the **Connected** badge (polled every
  3s, on window focus, and on any `409 Not connected` response).
- Selecting an entity loads its attributes (`mendixsystem$attribute` joined with
  the physical column types) and its id source (`mendixsystem$entityidentifier`:
  short id and `object_sequence`).
- Connection credentials are held in memory by the backend for the session and are
  never written to disk or logged there.

### Data Browser (SQL Console included)

One **Data Browser** menu holds both tools, sharing the same result grid
component and the existing connection session (PostgreSQL and SQL Server):

- **SQL Console** sits at the top: a CodeMirror SQL editor
  (`@codemirror/lang-sql`) with midnight-themed syntax highlighting and
  autocomplete - keywords (typing `se` offers `SELECT`), tables after
  `FROM`/`JOIN` (typing `cc.` lists tables containing `cc`), and columns after
  a table/alias dot, all from the connected database. Query tabs are
  autosaved in the browser (every keystroke, restored on reload); highlighting
  part of the editor and pressing **Run selection** runs only that part;
  accepting a table after FROM/JOIN with Tab/Enter appends its alias
  (`cc$customer` → `cc$customer cc`; long module prefixes are abbreviated via
  `MODULE_ALIASES` in `sqlSuggestions.ts`, e.g. `administration$channel` →
  `administration$channel am`), and a missing table alias is filled in
  automatically before running (e.g.
  `cc.active` against `FROM cc$customer` becomes `cc$customer cc ...`) so
  the statement cannot error on the qualifier. Non-ASCII string literals
  are sent as Unicode (`N'…'`) on SQL Server so Thai text such as `'สมชาย'`
  actually matches. Run SELECT queries and view results (first 1,000 rows)
  with duration and CSV download in the Data Browser grid below. Write
  statements (INSERT/UPDATE/DELETE/DDL) run directly in a transaction.
- **Data Browser** has a single mode: the result received from the SQL
  Console above, against the queried table (there is no separate table
  picker or browse mode). Scroll through its framed grid (rows-per-page
  batches, default 10, auto-loaded as you reach the bottom) with a leading
  row-number column and a footer embedded in the card (table, shown/total
  rows, pending edits) that sticks to the card's bottom while scrolling.
  Click cells to stage edits and **Commit changes** (or **Discard
  changes**), or click a row to select it and press the top **Delete**
  button (with confirmation). There is no read-only mode: tables without a
  primary key, and results without the PK column, commit by whole-row
  match; values are sent as parameters and identifiers come from metadata.

### Rows editor

- One typed column per attribute: text (with the attribute's max length), number,
  boolean (select), date and unsupported types (binary, hash string) rendered
  disabled. Enumeration values are free text in v1: telling an enum from a plain
  varchar needs the Mendix model, which the direct database path deliberately
  never reads, so no enum detection is wired in.
- One target-id column per column-storage association whose foreign key is on
  the entity's table; the direct insert writes it into that FK column. Junction
  associations are listed read-only with a note (their junction row is not part
  of the entity row), and the mxcli import path imports attributes only.
- Add row, add N empty rows (1-1000 at a time), delete row.
- **Lazy rows:** rows are rendered 50 per page with Previous/Next and a
  `Rows x–y of N` counter, so 1000+ rows (and 100+ columns) do not create
  100,000 inputs in the DOM at once; every row is still inserted.
- An empty cell means "not set": the column is left to the database on the direct
  path and becomes `NULL` when staging.

### Direct insert

- The **Direct** tab shows the SQL that would run, a **System user id** picker for
  `owner`/`changed_by` columns, and **Execute**, which stays disabled until the
  connected database's name is typed exactly.
- The SQL preview builds only the first 50 rows (with a note when there are more)
  so large row sets stay responsive; Execute still inserts every row.
- **Execute runs through a serial queue:** each request gets a job id, runs one
  at a time (each job in its own transaction with the sequence advance), and
  polls progress (`Queued`/`Inserting x / y rows`) until done or error.
- Every long-running action shows a **determinate** progress bar (no sliding
  animation) driven by real counts: queued Direct Execute and Bulk Import report
  rows inserted/total, Stage rows reports rows staged, Patch table Execute
  reports ids patched, and Patch SQL reports statements scanned / execution
  steps. Actions whose work is a single database call start at 0 and complete
  at 100% when it returns.
- The **System user id** picker is a combobox that lazily searches the app's
  `System.User` table by user name or id (20 per page, **Load more** for the next
  page), autocorrects an exact name or id to `Name (id)`, and sends the chosen
  Mendix user id. A numeric id can still be typed directly. The same picker is used
  by Bulk import.
- The preview is advisory: the ids are recomputed from a fresh sequence read
  inside the transaction that writes them.
- The rows, their ids and the `object_sequence` advance are written in one
  transaction; any failure rolls back all of it.
- Managed columns are filled: `created_date`/`changed_date` = insert time,
  `owner_id`/`changed_by_id` = the system user id, `mxobjectversion` = 1 when the
  column exists, and AutoNumber attributes take the next value from
  `mendixsystem$sequence` (its `current_value` is advanced in the same transaction).
- **Stop the Mendix app before a direct insert** - the runtime allocates ids from
  the same `object_sequence`, so inserting while it runs risks id collisions.

### Staging + mxcli

The **mxcli** tab:

1. Fill in the staging database connection (PostgreSQL or SQL Server, the same
   fields as the main connection).
2. **Stage rows** - the staging table `staging_<Entity>` is (re)created as nullable
   text columns and the rows written into it.
3. **Show script** - the generated `import from` MDL, shown read-only before it
   runs: connect to the staging database as `source`, select the staged columns,
   import them into the Mendix entity with `batch 500`.
4. **Run mxcli** - executes the script against the Mendix project (`.mpr`); on this
   path mxcli generates the ids and advances the sequence.

**SQL Server DSN caveat:** mxcli's SQL Server driver (go-mssqldb) reads the database
from the `?database=` query parameter of the DSN - the `sqlserver://host:port/db`
path form is silently ignored and connects to the login's default database instead.
The generated script always builds the DSN with `?database=`, and percent-encodes
the user, password and database so an `@`, `:` or `/` in them cannot change the
URL's shape.

### Bulk import from .sql file

The **Bulk import from .sql file** panel imports the INSERT rows of an uploaded file
into the table selected in the sidebar, using the fast direct-insert path:

- **Export SQL template** downloads a ready-to-fill `.sql` file for the selected
  entity (all writable attribute and association columns; `id`, managed columns,
  AutoNumber and binary columns are left out).
- Uploading a file previews the rows for the selected table: columns map to
  attribute/association names, `id` (missing or old) and managed columns are
  dropped and regenerated, and INSERTs for other tables/non-INSERT statements are
  skipped and counted.
- Bulk import reads plain literal `VALUES` only; SQL scripts with `DECLARE`/
  variables or expressions should use **Patch SQL file** instead.
- **Import** requires the system user (lazy picker) and the typed database name;
  everything runs in one transaction.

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

### Patch SQL file

The **Patch SQL file** panel takes an uploaded `.sql` file of INSERT statements and
checks the Mendix ids it carries against the connected database - read-only on the
database.

- Statements are tokenized one by one. `INSERT INTO <known Mendix table>
  (<columns>) VALUES (...)` statements are parsed with full literal values,
  including expressions, functions and variables inside `VALUES`; their numeric
  `id` cells are validated/rewritten while expressions stay untouched. Other
  statements (`SET`, `DECLARE`, `UPDATE`, ...) are passed through unchanged and
  counted as "unparsed".
- Each inserted row's `id` is validated (decode, registered short id, duplicate
  within the file or against rows already in the table). One new id is assigned
  per distinct invalid object, from its entity's sequence.
- Every later reference to a moved object is rewritten with the same value:
  association columns, junction tables and the system account columns for
  account-like entities.
- The patched file ends with the `object_sequence` updates it needs (for every
  touched entity whose sequence must move), so running it later cannot collide with
  the runtime.
- The id mapping and the patched SQL are shown, the file can be downloaded, and
  executing it is optional - the whole patched file runs as one batch in one
  transaction (so T-SQL `DECLARE` variables keep their scope) after the database
  name is typed, and rolls back on any failure.

## Deferred / known limitations (v1)

- **Specializations are refused for insert and patch.** Insert refuses a
  specialization entity (the picker disables it); patch refuses both a
  specialization and a base entity that has specializations, because the ids are
  shared across the inheritance chain and one entity's patch cannot rewrite them
  safely.
- **Junction associations are read-only.** Column-storage associations are
  editable as a target-id column; a junction association's rows live in a
  separate table, so they are shown with a note and can be rewritten by the
  patch paths but are not edited or inserted by hand.
- **SQL patch reference rewriting is forward-only.** A reference that appears
  before the INSERT of the object it points at is not rewritten (the mapping is
  built in file order).
- **No live search, so no debounce on it.** The entity picker is a plain select
  over the catalog; the only debounced request today is the insert panel's
  advisory SQL preview (150 ms).
- `GO` batch separators are not statement terminators for the SQL patch: a file
  that uses `GO` instead of `;` passes those batches through unparsed.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Backend (tsx watch) and frontend (Vite) together |
| `npm test` | Tests in every workspace |
| `npm run e2e -w frontend` | Playwright end-to-end tests (needs `.env`, see below) |
| `npm run build` | Type-check/build every workspace |
| `npm run exe` | Portable browser-server exe (`build/insertmendix.exe`) |
| `npm run electron:dev` | Electron desktop app from source |
| `npm run electron:pack` | Unpacked Electron app in `release/win-unpacked/` |
| `npm run electron:build` | Electron NSIS installer + portable exe in `release/` |
| `npm run electron:smoke` | Probe the Electron shell via the smoke hook |

Per workspace: `npm run dev -w backend`, `npm test -w backend`, `npm run build -w frontend`, ...

## Testing

- `npm test` (or `npm test -w backend` / `npm test -w frontend`) runs the unit tests:
  Vitest on the backend, Vitest + jsdom + Testing Library on the frontend.
- The SQL Server integration suites are **opt-in**: they read the connection from the
  git-ignored `.env` at the repository root (unprefixed keys `host`, `port`,
  `database`, `authentication`, `username`, `password`) and skip cleanly when it is
  absent. They are read-only against the Mendix test database, except the staging
  test, which creates and replaces its own staging table.

### End-to-end tests (Playwright)

The browser specs in `frontend/e2e/` drive the real UI against the real backend and
the SQL Server test database from `.env`. Install Chromium once with
`npx playwright install chromium`, then:

```powershell
npm run e2e -w frontend
```

- `frontend/playwright.config.ts` starts both dev servers itself (backend on 4000,
  frontend on 5173) and loads the root `.env`; credentials are never printed or
  written to a file.
- If port 5173 is already taken by another app, set `E2E_FRONTEND_PORT` instead of
  stopping it: `$env:E2E_FRONTEND_PORT = 5273; npm run e2e -w frontend`.
- The default run only reads the Mendix database (Execute is asserted on, never
  clicked); staging writes go to `insertmendix_staging` (override with
  `E2E_STAGING_DATABASE`). The one write spec is opt-in and deletes its row again
  through the API: `$env:E2E_ALLOW_WRITE = '1'; npm run e2e -w frontend`.

## Project layout

```
backend/    Express + TypeScript API (database connectors, ids, SQL builder, routes)
frontend/   React + TypeScript + Vite UI
docs/       Design and implementation plans
```

## Safety notes

- **Stop the Mendix app before a direct insert.** The runtime allocates ids from the
  same `object_sequence`, so inserting while it runs risks id collisions.
- **Connection credentials:** the active connection is held in backend memory
  for the session and is never logged. Saved connections (including the password)
  are written to `data/connections.json` on this machine so they survive a
  reload and a port change; the file is git-ignored and created with owner-only
  permissions where the OS supports it. Use **Delete** in the sidebar to remove
  one from the file. The `.env` used by the integration tests is git-ignored and
  never leaves the machine.
- The generated SQL/MDL is always shown before anything executes.
