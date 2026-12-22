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

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Backend (tsx watch) and frontend (Vite) together |
| `npm test` | Tests in every workspace |
| `npm run build` | Type-check/build every workspace |

Per workspace: `npm run dev -w backend`, `npm test -w backend`, `npm run build -w frontend`, ...

The frontend test script uses `--passWithNoTests` so the workspace stays green before its
first test exists; drop that flag once frontend tests land (Task 6 of the foundation plan).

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
  backend in the request body and are never written to disk or logged.
- The generated SQL/MDL is always shown before anything executes.
