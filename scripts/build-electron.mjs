// Bundles the backend app for Electron's main process into a single CJS file.
//
//   electron/server-entry.ts -> electron-dist/server.cjs
//
// Dependencies (express, pg, mssql) are bundled; optional native add-ons the
// drivers load inside try/catch stay external. The built frontend
// (frontend/dist) is served as static files and packaged unchanged.
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (!existsSync(path.join(root, 'frontend', 'dist', 'index.html'))) {
  console.error('frontend/dist is missing: run npm run build first');
  process.exit(1);
}

const outDir = path.join(root, 'electron-dist');
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(root, 'electron', 'server-entry.ts')],
  outfile: path.join(outDir, 'server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: false,
  logLevel: 'warning',
  // Optional native add-ons the drivers load inside try/catch: absent is fine.
  external: [
    'pg-native',
    'kerberos',
    'snappy',
    'bufferutil',
    'utf-8-validate',
    'cpu-features',
    'ssh2',
  ],
});

console.log(`Bundled backend for Electron: ${path.join(outDir, 'server.cjs')}`);
