# insertmendix Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `insertmendix` - a local Node + React web app that connects to a Mendix PostgreSQL or SQL Server database, lists its entities, lets the user type rows, generates valid Mendix ids, and inserts the rows directly (one transaction with the sequence advance) or stages them and runs `mxcli import from`.

**Architecture:** An Express + TypeScript backend with a small database abstraction (`pg` / `mssql`), pure modules for id encoding, dialect-aware SQL building and the mxcli MDL, and REST routes. A React + TypeScript frontend with three panels: connection, rows, insert. The Mendix id formula and metadata tables are the contract (see the design).

**Tech Stack:** Node 24, TypeScript, Express, `pg`, `mssql`, Vitest + Supertest; React 19 + Vite + TypeScript + Testing Library.

**Spec:** `D:\insertmendix\docs\superpowers\specs\2026-12-23-insertmendix-design.md`

## Global Constraints

- Everything lives under `D:\insertmendix`. The tool is standalone (it never writes to `D:\createwidget`).
- Windows 11 / PowerShell. Node 24 / npm 11. No Docker - unit paths use fakes, and integration tests against the real SQL Server test database (`localhost:1433`, `mxloan`, credentials in the git-ignored `.env` under the unprefixed keys `host/port/database/authentication/username/password`) load it with Node's `process.loadEnvFile()` and **skip when `.env` is absent**. Integration tests are read-only against `mxloan` unless a test creates and drops its own scratch schema/table.
- Connection credentials stay in memory: never written to disk, never logged.
- The only Mendix-system write is `mendixsystem$entityidentifier.object_sequence` (plus the entity rows themselves); metadata reads are read-only.
- Identifiers in generated SQL come only from metadata, never from user text; values are parameters.
- The generated SQL/MDL is shown before anything runs.
- The Mendix app must be stopped for a direct insert (stated in the UI and the README).
- Ids are 64-bit: the backend works with `BigInt` and serializes ids as strings.
- TDD: failing test first, then implementation, then commit.

## Review Focus

1. **Id math in 64 bits.** `(short_id << 48) | (seq << 7) | random` overflows JS numbers; the id module must use `BigInt` and the known decode (`26740122787512798` → 95/3/94) must be a test. A `Number` implementation passes small tests and corrupts large ids.
2. **Sequence and rows are one transaction.** A direct insert that advances `object_sequence` but rolls back the rows (or the reverse) leaves the app handing out used or skipped ids; the test must simulate a failure mid-insert and assert nothing changed.
3. **Dialect quoting.** PostgreSQL `"schema"."table"` vs SQL Server `[dbo].[table]`; a value containing `]`, `'` or `%` must not break the statement (identifiers from metadata only, values parameterized).
4. **The mxcli script is runnable.** The generated MDL must be valid for `mxcli exec` (header `mdl 1;`, `sql connect ... as source;`, `import from source query ... into Module.Entity map (...) batch N;`) and use the staging table and columns it just created.
5. **Boolean and date mapping per dialect.** Mendix Booleans are `true/false` in PostgreSQL and `1/0` (bit) in SQL Server; a wrong mapping inserts silently wrong data.
6. **Patch updates every reference.** Changing a row's id without rewriting one association column (column storage, junction storage, or a system FK like `property.account_id`) leaves orphaned links that the runtime resolves to nothing; the patch test must cover all three kinds and a mid-patch failure must roll everything back.
7. **SQL patching keeps one mapping per object.** If a parent row and the child rows that reference it get different new ids, the file inserts orphans; the mapping is per distinct old id, applied everywhere it appears, and the sequence update is appended so running the file later cannot collide with the runtime.

---

### Task 1: Scaffold the workspace

**Files:**
- Create: `package.json` (workspaces `backend`, `frontend`), `.gitignore`, `README.md`
- Create: `backend/package.json`, `backend/tsconfig.json`, `backend/src/app.ts`, `backend/src/server.ts`
- Create: `frontend/` (Vite `react-ts` template)
- Test: `backend/src/app.test.ts`

**Interfaces:**
- Produces: `createApp(): express.Express` exporting `GET /api/health` → `200 { status: 'UP' }`; npm scripts `dev`, `test`, `build` at the root and in each workspace.

- [ ] **Step 1: Init git and the workspace**

```powershell
cd D:\insertmendix
git init
npm init -y
```
Edit `package.json`: `"private": true, "workspaces": ["backend", "frontend"]`.

- [ ] **Step 2: Backend package**

```powershell
mkdir backend/src
cd backend
npm init -y
npm i express
npm i -D typescript tsx vitest supertest @types/express @types/supertest @types/node
```
`backend/package.json` scripts: `"dev": "tsx watch src/server.ts"`, `"test": "vitest run"`, `"build": "tsc"`.
`tsconfig.json`: `target ES2022`, `module NodeNext`, `moduleResolution NodeNext`, `strict true`, `outDir dist`, `rootDir src`.

- [ ] **Step 3: Write the failing test**

`backend/src/app.test.ts`:
```ts
import request from 'supertest';
import { createApp } from './app';
import { describe, it, expect } from 'vitest';

describe('health', () => {
  it('is up', async () => {
    const res = await request(createApp()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'UP' });
  });
});
```

- [ ] **Step 4: Run it and watch it fail** - `npm test` in `backend/` → FAIL (cannot find `./app`).

- [ ] **Step 5: Implement** `backend/src/app.ts`:
```ts
import express from 'express';
export function createApp() {
  const app = express();
  app.use(express.json());
  app.get('/api/health', (_req, res) => res.json({ status: 'UP' }));
  return app;
}
```
and `server.ts` (`createApp().listen(4000)`).

- [ ] **Step 6: Frontend scaffold**

```powershell
cd D:\insertmendix
npm create vite@latest frontend -- --template react-ts
cd frontend
npm install
npm i -D vitest @testing-library/react @testing-library/jest-dom jsdom
```
Add to `vite.config.ts`: the proxy `/api` → `http://localhost:4000`, and a `test` block (`environment: 'jsdom'`, `setupFiles: ['./src/setupTests.ts']`); `src/setupTests.ts` imports `@testing-library/jest-dom`. Add `"test": "vitest run"` to `frontend/package.json`.

- [ ] **Step 7: Run everything and commit**

```powershell
cd D:\insertmendix
npm test --workspace backend
git add -A
git commit -m "chore: scaffold insertmendix workspace"
```

---

### Task 2: The Mendix id module

**Files:**
- Create: `backend/src/ids/mendixId.ts`
- Test: `backend/src/ids/mendixId.test.ts`

**Interfaces:**
- Produces:
  ```ts
  interface DecodedId { shortId: bigint; sequence: bigint; random: bigint }
  function encodeId(shortId: bigint, sequence: bigint, random: bigint): bigint
  function decodeId(id: bigint): DecodedId
  function generateIds(shortId: bigint, startSequence: bigint, count: number, random?: () => bigint): bigint[]
  ```

- [ ] **Step 1: Write the failing tests**
```ts
it('decodes a real id', () => expect(decodeId(26740122787512798n)).toEqual({ shortId: 95n, sequence: 3n, random: 94n }));
it('round-trips', () => expect(encodeId(95n, 3n, 94n)).toBe(26740122787512798n));
it('generates consecutive ids with distinct random suffixes', () => { const ids = generateIds(95n, 3n, 3, () => 1n); expect(ids).toEqual([encodeId(95n,3n,1n), encodeId(95n,4n,1n), encodeId(95n,5n,1n)]); });
it('rejects out-of-range parts', () => expect(() => encodeId(1n << 16n, 0n, 0n)).toThrow());
```
- [ ] **Step 2: Run to fail** - `npm test -w backend -- mendixId` → FAIL.
- [ ] **Step 3: Implement** with `BigInt` shifts and range checks (shortId < 2^16, sequence < 2^41, random < 128).
- [ ] **Step 4: Pass and commit**
```powershell
git add backend/src/ids
git commit -m "feat(backend): Mendix id encode/decode"
```

---

### Task 3: Dialect-aware SQL builder

**Files:**
- Create: `backend/src/sql/dialect.ts`, `backend/src/sql/insertBuilder.ts`
- Test: `backend/src/sql/insertBuilder.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type Dialect = 'postgres' | 'sqlserver';
  function quoteIdent(dialect: Dialect, name: string): string;   // "a"."b" | [a].[b]
  function insertSql(dialect: Dialect, table: string, columns: { name: string; value: unknown }[]): { sql: string; params: unknown[] };
  function insertManySql(dialect: Dialect, table: string, columns: string[], rows: unknown[][]): { sql: string; params: unknown[] };
  ```
  Values are parameterized (`$1` for PostgreSQL, `@p1` for SQL Server); booleans are coerced per dialect (`true`/`1`), `Date` stays a `Date`, `null` stays `null`, `bigint` becomes a string parameter.

- [ ] **Step 1: Write the failing tests**
```ts
it('quotes per dialect', () => { expect(quoteIdent('postgres','my$table')).toBe('"my$table"'); expect(quoteIdent('sqlserver','dbo.my$table')).toBe('[dbo].[my$table]'); });
it('parameterizes values', () => { const r = insertSql('postgres','t',[{name:'a',value:"o'brien"}]); expect(r.sql).toBe('INSERT INTO "t" ("a") VALUES ($1)'); expect(r.params).toEqual(["o'brien"]); });
it('maps booleans per dialect', () => { expect(insertSql('postgres','t',[{name:'b',value:true}]).params).toEqual([true]); expect(insertSql('sqlserver','t',[{name:'b',value:true}]).params).toEqual([1]); });
it('emits a multi-row insert', () => { ... });
```
- [ ] **Step 2: Run to fail**, **Step 3: Implement**, **Step 4: Pass and commit**
```powershell
git commit -m "feat(backend): dialect-aware insert builder"
```

---

### Task 4: Database abstraction and metadata reader

**Files:**
- Create: `backend/src/db/MendixDb.ts` (interface), `backend/src/db/PgMendixDb.ts`, `backend/src/db/MssqlMendixDb.ts`, `backend/src/db/fakeMendixDb.ts` (test double)
- Create: `backend/src/metadata/metadata.ts`
- Test: `backend/src/metadata/metadata.test.ts`

**Interfaces:**
- Produces:
  ```ts
  interface ConnectionConfig { dialect: Dialect; host: string; port: number; database: string; user: string; password: string; schema?: string }
  interface MendixDb { query<T>(sql: string, params?: unknown[]): Promise<T[]>; execute(sql: string, params?: unknown[]): Promise<number>; close(): Promise<void>; dialect: Dialect }
  async function listEntities(db: MendixDb): Promise<{ entityName: string; tableName: string; specialization: boolean }[]>
  async function entityDetail(db: MendixDb, entityName: string): Promise<{ attributes: AttributeMeta[]; associations: AssociationMeta[]; shortId: bigint; objectSequence: bigint }>
  interface AttributeMeta { name: string; column: string; type: number; length: number | null; autoNumber: boolean }
  interface AssociationMeta { name: string; storage: 1 | 2; table: string; parentColumn: string; childColumn: string }
  ```
  The queries are the metadata tables from the design (`mendixsystem$entity`, `$attribute`, `$association`, `$entityidentifier`); `specialization` is `superentity_id is not null`.

- [ ] **Step 1: Write the failing tests** against `fakeMendixDb` (a map of SQL pattern → rows):
```ts
it('lists entities with their table names and specialization flag', ...)
it('reads attributes and associations for one entity', ...)
it('reads short id and object sequence', ...)
```
- [ ] **Step 2: Run to fail**, **Step 3: Implement** `metadata.ts` and the three `MendixDb` implementations (`pg` and `mssql` construct from the design's connection fields; `fakeMendixDb` for tests).
- [ ] **Step 4: Pass and commit**
```powershell
git commit -m "feat(backend): Mendix database metadata reader"
```

---

### Task 5: Connection and catalog API

**Files:**
- Create: `backend/src/api/connectionRoutes.ts`, `backend/src/api/sessionStore.ts`
- Modify: `backend/src/app.ts` (mount the routes)
- Test: `backend/src/api/connectionRoutes.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/connect { dialect, host, port, database, user, password, schema? }` → `200 { ok: true, entities: [...] }`; `400` with `{ error }` on a bad body; `502` with `{ error }` when the DB refuses the connection.
  - `GET /api/entities` → the last connected database's entities (`409` when not connected).
  - `GET /api/entities/:name` → the entity detail (`404` unknown entity).
  - The session store keeps the `MendixDb` in memory keyed by a request-scoped `x-session-id` header (the frontend keeps it in memory); it never persists credentials.

- [ ] **Step 1: Write the failing tests** with Supertest and an injectable factory (`createApp({ connect: async () => fakeMendixDb })`):
```ts
it('connects and returns entities', ...)
it('rejects a bad body with 400', ...)
it('returns 409 before connect', ...)
it('returns an entity detail', ...)
```
- [ ] **Step 2: Run to fail**, **Step 3: Implement**, **Step 4: Pass and commit**
```powershell
git commit -m "feat(backend): connection and catalog API"
```

---

### Task 6: Connection and entity panels (frontend)

**Files:**
- Create: `frontend/src/api/client.ts`, `frontend/src/pages/HomePage.tsx`, `frontend/src/components/ConnectionPanel.tsx`, `EntitySelect.tsx`
- Test: `frontend/src/components/ConnectionPanel.test.tsx`

- [ ] **Step 1: Failing test** - the form posts the connection and shows the returned entity names; an error response shows the server message.
- [ ] **Step 2: Implement** - connection form (dialect select, host, port, database, user, password, schema) + "Connect", then an entity `<select>` fed by the response.
- [ ] **Step 3: Run** `npm test` in `frontend/` → PASS, commit
```powershell
git commit -m "feat(frontend): connection and entity panels"
```

---

### Task 7: Rows editor

**Files:**
- Create: `frontend/src/components/RowsEditor.tsx`, `frontend/src/types.ts`
- Test: `frontend/src/components/RowsEditor.test.tsx`

**Interfaces:**
- Produces:
  ```ts
  interface RowDraft { key: string; values: Record<string, string> }
  <RowsEditor attributes={AttributeMeta[]} rows={RowDraft[]} onChange={(rows: RowDraft[]) => void} />
  ```
  Typed inputs per attribute: text, number, boolean select, date input, enum (distinct values) select with free text. Buttons: Add row, Add N empty rows (a number input + button), Delete row.
  `AttributeMeta` here is the frontend's own type in `frontend/src/types.ts` (a mirror of the backend interface, not an import across the workspace).

- [ ] **Step 1: Failing tests** - add a row, add 5 empty rows, delete a row, edit a cell reports the new value with the row key.
- [ ] **Step 2: Implement**, **Step 3: Pass and commit**
```powershell
git commit -m "feat(frontend): editable rows table"
```

---

### Task 8: Direct insert (backend)

**Files:**
- Create: `backend/src/api/insertRoutes.ts`, `backend/src/insert/directInsert.ts`
- Test: `backend/src/insert/directInsert.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/sql/preview { entity, rows }` → `200 { sql, params, ids }` (advisory; the ids shown are a snapshot).
  - `POST /api/insert { entity, rows, systemUserId, confirmDatabaseName }` → `200 { inserted, ids }`; `409` if `confirmDatabaseName` does not equal the connected database name.
  - `directInsert(db, entity, rows, systemUserId)` runs in one transaction: read `object_sequence`, compute ids, insert rows (with `mxobjectversion = 1`, `created_date`/`changed_date` = now, `owner_id`/`changed_by_id` = systemUserId), update `object_sequence = old + N`, commit; any failure rolls everything back.

- [ ] **Step 1: Write the failing tests**
```ts
it('inserts N rows and advances the sequence by N', ...)
it('rolls back both the rows and the sequence on failure', ...)   // make the last insert throw
it('refuses when the confirmation name differs', ...)
it('fills managed columns', ...)
```
- [ ] **Step 2: Run to fail**, **Step 3: Implement**, **Step 4: Pass and commit**
```powershell
git commit -m "feat(backend): direct insert with sequence advance"
```

---

### Task 9: Staging and mxcli (backend)

**Files:**
- Create: `backend/src/staging/staging.ts`, `backend/src/mxcli/mxcliScript.ts`, `backend/src/api/stagingRoutes.ts`
- Test: `backend/src/mxcli/mxcliScript.test.ts`, `backend/src/staging/staging.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/stage { staging: ConnectionConfig, entity, rows }` → `200 { table: 'staging_<entity>', rows: N }` - creates the staging table (dialect-aware DDL with the mapped columns) and inserts the rows.
  - `POST /api/mxcli/script { staging, entity, mendixEntity, projectPath }` → `200 { mdl: string }`:
    ```sql
    mdl 1;
    sql connect postgres '<dsn>' as source;
    import from source query 'SELECT ... FROM staging_x' into Module.Entity
      map (col as Attribute, ...)
      batch 500;
    ```
  - `POST /api/mxcli/run` → runs `mxcli exec <tmp>.mdl -p <projectPath>` and returns `{ exitCode, output }`.

- [ ] **Step 1: Failing tests** - the MDL has the header, the connect line with the alias, the query listing the staging columns in attribute order, and the map entries; staging DDL quotes per dialect.
- [ ] **Step 2: Implement**, **Step 3: Pass and commit**
```powershell
git commit -m "feat(backend): staging tables and mxcli import"
```

---

### Task 10: Insert panel (frontend) + README

**Files:**
- Create: `frontend/src/components/InsertPanel.tsx` (tabs Direct / mxcli with the SQL preview, the confirmation input, Execute, Stage, Show script, Run mxcli)
- Create: `README.md` (how to run, the stopped-app requirement, credentials are in-memory only, the two paths)
- Test: `frontend/src/components/InsertPanel.test.tsx`

- [ ] **Step 1: Failing test** - the preview renders the SQL; Execute stays disabled until the typed database name matches.
- [ ] **Step 2: Implement**, **Step 3: Run all gates** (`npm test -w backend`, `npm test -w frontend`, `npm run build -w backend`, `npm run build -w frontend`) → green, commit
```powershell
git commit -m "feat(frontend): insert panel and README"
```

---

### Task 11: Patch table (backend + frontend)

**Files:**
- Create: `backend/src/patch/patchTable.ts`, `backend/src/api/patchRoutes.ts`
- Create: `frontend/src/components/PatchPanel.tsx`
- Test: `backend/src/patch/patchTable.test.ts`, `frontend/src/components/PatchPanel.test.tsx`

**Interfaces:**
- Produces:
  - `POST /api/patch/preview { entity }` → `200 { checked, invalid: [{ id, problems: string[], newId }] }` - read-only: decode each id, flag `wrong-short-id` / `duplicate` / `undecodable`, propose `newId` from the entity's sequence.
  - `POST /api/patch/run { entity, confirmDatabaseName }` → `200 { patched }`; `409` when the typed name differs; all in one transaction.
  - `patchTable(db, entity, confirmDatabaseName)`: for each invalid row update the row's `id` and every reference discovered from `mendixsystem$association` (column storage: the referencing column on the parent or child table; junction storage: both columns of the junction table), plus system references where relevant (`property.account_id`, `account_role`, `password_reset_token`, `owner_id`/`changed_by_id` when the patched entity is account-like `System.User`), then set `object_sequence` above the highest sequence in use. No row is deleted.

- [ ] **Step 1: Write the failing backend tests** (fake DB):
```ts
it('flags wrong short ids, duplicates and undecodable ids', ...)      // preview returns exactly those rows
it('rewrites ids and every association reference', ...)               // column-storage FK + junction table + property.account_id
it('advances the sequence above the patched ids', ...)
it('rolls back everything when a later update fails', ...)
it('refuses a wrong confirmation name', ...)                           // 409
```
- [ ] **Step 2: Run to fail**, **Step 3: Implement** `patchTable.ts` and the routes, **Step 4: Pass and commit**
```powershell
git commit -m "feat(backend): patch invalid table ids and their references"
```
- [ ] **Step 5: Frontend** - `PatchPanel` in the entity panel: a "Patch table" button, the preview list (old id, problems, new id) and a typed-name confirmation before Execute; failing test first, then commit
```powershell
git commit -m "feat(frontend): patch table panel"
```

---

### Task 12: Patch SQL (backend + frontend)

**Files:**
- Create: `backend/src/patch/sqlPatcher.ts`, `backend/src/api/sqlPatchRoutes.ts`
- Create: `frontend/src/components/PatchSqlPanel.tsx`
- Test: `backend/src/patch/sqlPatcher.test.ts`, `frontend/src/components/PatchSqlPanel.test.tsx`

**Interfaces:**
- Produces:
  - `POST /api/sql/patch { sql }` → `200 { patchedSql, mapping: [{ entity, oldId, newId }], unparsed }` - never writes to the database.
  - `POST /api/sql/patch/run { sql, confirmDatabaseName }` → `200 { executed }`; `409` on a wrong name; one transaction.
  - `patchSql(db, sql)`: tokenize statement by statement (single-quoted strings with doubled quotes, numbers, NULL, booleans; anything untokenizable is passed through and counted as `unparsed`); rewrite only `INSERT INTO <known Mendix table> (<columns>) VALUES (...)`; validate the inserted row's `id` (decode, registered short_id, duplicates within the file and against existing rows in the DB); assign one new id per distinct invalid object from its entity's sequence; rewrite every reference to that object in later statements (association columns from `mendixsystem$association`, junction tables, system FKs); append `UPDATE mendixsystem$entityidentifier SET object_sequence = ...` statements for every touched entity.

- [ ] **Step 1: Write the failing backend tests** (fake DB):
```ts
it('rewrites a parent id and the child reference to the same value', ...)
it('keeps a valid id', ...)
it('separates duplicate ids within the file', ...)
it('passes unparsed statements through unchanged', ...)
it('appends the sequence update for every touched entity', ...)
it('never writes to the database in the preview endpoint', ...)
it('executes in one transaction and rejects a wrong confirmation name', ...)
```
- [ ] **Step 2: Run to fail**, **Step 3: Implement** the tokenizer, the patcher and the routes, **Step 4: Pass and commit**
```powershell
git commit -m "feat(backend): patch ids inside an uploaded SQL file"
```
- [ ] **Step 5: Frontend** - `PatchSqlPanel`: file input, mapping preview, patched SQL preview with a download button, and an optional Execute with the typed-name confirmation; failing test first (`Execute is disabled until the name matches`), then commit
```powershell
git commit -m "feat(frontend): patch SQL panel"
```

---

### Task 13: Close-out

- [ ] **Step 1: Run all gates** and record the counts in the report.
- [ ] **Step 2: Update the inventory of features in `README.md` (what v1 supports, what is deferred: specializations, junction associations editable, etc.) and commit**
```powershell
git commit -m "docs: insertmendix v1 close-out"
```

