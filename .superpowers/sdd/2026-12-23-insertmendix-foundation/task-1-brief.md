### Task 1: Scaffold the workspace

**Files:**
- Create: `package.json` (workspaces `backend`, `frontend`), `.gitignore`, `README.md`
- Create: `backend/package.json`, `backend/tsconfig.json`, `backend/src/app.ts`, `backend/src/server.ts`
- Create: `frontend/` (Vite `react-ts` template)
- Test: `backend/src/app.test.ts`

**Interfaces:**
- Produces: `createApp(): express.Express` exporting `GET /api/health` โ’ `200 { status: 'UP' }`; npm scripts `dev`, `test`, `build` at the root and in each workspace.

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

- [ ] **Step 4: Run it and watch it fail** - `npm test` in `backend/` โ’ FAIL (cannot find `./app`).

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
Add to `vite.config.ts`: the proxy `/api` โ’ `http://localhost:4000`, and a `test` block (`environment: 'jsdom'`, `setupFiles: ['./src/setupTests.ts']`); `src/setupTests.ts` imports `@testing-library/jest-dom`. Add `"test": "vitest run"` to `frontend/package.json`.

- [ ] **Step 7: Run everything and commit**

```powershell
cd D:\insertmendix
npm test --workspace backend
git add -A
git commit -m "chore: scaffold insertmendix workspace"
```

---


