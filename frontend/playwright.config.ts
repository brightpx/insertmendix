import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { defineConfig, devices } from '@playwright/test'

const root = resolve(import.meta.dirname, '..')

// The SQL Server connection lives in the git-ignored .env at the repository
// root (the same file the backend integration tests use). It is loaded here,
// in the process that spawns the tests and the dev servers, so the specs read
// the credentials from process.env - they are never printed or written out.
const envFile = resolve(root, '.env')
if (existsSync(envFile)) {
  process.loadEnvFile(envFile)
  // loadEnvFile never overrides a variable that already exists, and Windows
  // always defines USERNAME - so let the file's own values win.
  for (const [key, value] of Object.entries(parseEnv(readFileSync(envFile, 'utf8')))) {
    process.env[key] = value
  }
}

// Vite's default port. Another app may already hold it on this machine; set
// E2E_FRONTEND_PORT instead of killing someone else's server.
const frontendPort = Number(process.env.E2E_FRONTEND_PORT ?? 5173)
// The backend's port is fixed in backend/src/server.ts (loopback only).
const backendUrl = 'http://localhost:4000'
const frontendUrl = `http://localhost:${frontendPort}`

export default defineConfig({
  testDir: './e2e',
  // The specs share one Mendix database and one staging table: run them in
  // order, one at a time.
  fullyParallel: false,
  workers: 1,
  forbidOnly: process.env.CI !== undefined,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  // The generated MDL carries the staging DSN (credentials), so no trace,
  // screenshot or video may be kept as an artifact on failure.
  reporter: 'list',
  use: {
    baseURL: frontendUrl,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'npm run dev',
      cwd: resolve(root, 'backend'),
      url: `${backendUrl}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `npm run dev -- --port ${frontendPort} --strictPort`,
      cwd: resolve(root, 'frontend'),
      url: frontendUrl,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
})
