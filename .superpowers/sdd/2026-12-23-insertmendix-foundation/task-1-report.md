# Task 1 report - Scaffold the workspace

Plan: `docs/superpowers/plans/2026-12-23-insertmendix-foundation.md` (Task 1)
Commit: `40df531 chore: scaffold insertmendix workspace` (on top of `fe1254e`)

## What I implemented

- **Root workspace** - `package.json` with `"private": true` and
  `"workspaces": ["backend", "frontend"]`, plus root scripts `dev`, `test`, `build`.
- **Backend** (`backend/`) - Express 5 + TypeScript:
  - `src/app.ts`: `createApp(): express.Express` with JSON middleware and
    `GET /api/health` -> `200 { status: 'UP' }`.
  - `src/server.ts`: `createApp().listen(4000)`.
  - `src/app.test.ts`: the Supertest health test (written first).
  - `tsconfig.json`: ES2022, NodeNext module/resolution, strict, `outDir dist`,
    `rootDir src` (plus `esModuleInterop`/`skipLibCheck`, and test files excluded
    from the tsc build - see self-review).
  - Scripts: `dev` = `tsx watch src/server.ts`, `test` = `vitest run`, `build` = `tsc`.
- **Frontend** (`frontend/`) - Vite 8 `react-ts` template, installed with npm,
  plus `vitest`, `@testing-library/react`, `@testing-library/jest-dom`, `jsdom`:
  - `vite.config.ts`: proxy `/api` -> `http://localhost:4000`, and a `test` block
    with `environment: 'jsdom'` and `setupFiles: ['./src/setupTests.ts']`.
  - `src/setupTests.ts`: imports `@testing-library/jest-dom`.
  - `"test": "vitest run"` added to `frontend/package.json`.
- **Repository hygiene** - `.gitignore` (node_modules, dist, coverage, logs, env
  files, editor/OS noise) and a root `README.md` (what the app is, how to run,
  the stopped-Mendix-app warning, credentials-in-memory-only note).

## Verification and results

| Check | Command | Result |
|---|---|---|
| Backend test (brief step 7) | `npm test --workspace backend` (from root) | PASS - 1 file, 1 test |
| Backend build | `npm run build --workspace backend` | PASS - tsc clean, `dist/` has only `app.js`, `server.js` |
| Frontend build | `npm run build --workspace frontend` | PASS - `tsc -b` clean, Vite built 20 modules (258 ms) |
| Root build | `npm run build` | PASS - both workspaces |
| Health endpoint over HTTP | started `node backend/dist/server.js`, requested `/api/health` | `HTTP 200 {"status":"UP"}` |

Frontend `npm test` currently exits 1 with "No test files found" - expected, the
frontend gets its first test in Task 6.

## TDD evidence

**RED** - `backend/src/app.test.ts` written before `app.ts`, then `npm test` in `backend/`:

```
 FAIL  src/app.test.ts [ src/app.test.ts ]
Error: Cannot find module './app' imported from D:/insertmendix/backend/src/app.test.ts
 ❯ src/app.test.ts:2:1
      2| import { createApp } from './app';
 Test Files  1 failed (1)
      Tests  no tests
```

**GREEN** - after implementing `app.ts` + `server.ts`, `npm test` in `backend/`:

```
 Test Files  1 passed (1)
      Tests  1 passed (1)
```

## Files changed (commit `40df531`)

- Root: `package.json`, `package-lock.json`, `.gitignore`, `README.md`
- Backend: `backend/package.json`, `backend/tsconfig.json`,
  `backend/src/app.ts`, `backend/src/app.test.ts`, `backend/src/server.ts`
- Frontend: the Vite template (`index.html`, `src/*`, `public/*`, tsconfigs,
  `.oxlintrc.json`, `.gitignore`) plus `frontend/vite.config.ts`,
  `frontend/src/setupTests.ts`, `frontend/package.json`
- `.superpowers/sdd/...` ledger files (swept in by the brief's `git add -A`)

## Self-review findings

1. **Compiled test broke `npm test` after a build.** My first `tsc` run emitted
   `dist/app.test.js`, which Vitest then collected and failed on (Vitest cannot
   be `require`d from CommonJS). Fixed by excluding `src/**/*.test.ts` from the
   backend tsconfig build; `dist/` now holds only `app.js` and `server.js`, and
   the backend test passes again from the root.
2. **Root `dev` needs a runner.** npm has no parallel workspace script runner
   (`npm run --workspaces` is serial and `tsx watch` never exits), so root `dev`
   uses `concurrently` (added as a root devDependency). The brief fixes the
   script names but not their bodies.
3. **Backend is CommonJS** (`"type": "commonjs"` from `npm init -y`) with
   `module: NodeNext`, which keeps the brief's extensionless `import ... from
   './app'` valid. The frontend is ESM as the Vite template ships it.
4. **`.superpowers/` ledger committed**: the brief's `git add -A` includes the
   SDD brief/progress files. This report was written after the commit, so it is
   not in it.

## Issues or concerns

- Root `npm test` fails on the frontend workspace until Task 6 adds its first
  test (no test files -> Vitest exits 1). I did not add `passWithNoTests` since
  the brief specifies the exact test block; say the word if you want it.
- `concurrently` is the one dependency not named in the brief (see self-review 2).
- Resolved versions today: Express 5.3, TypeScript 7.1, Vitest 5.1, Vite 8.4,
  React 19.3, Node 24.16, npm 11.13.
