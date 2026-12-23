// Bundles the backend into one CommonJS file and packs it, with the built
// frontend, into a single executable with @yao-pkg/pkg.
//
//   npm run exe        -> build/insertmendix.exe (Windows x64)
//
// The exe is self-contained (Node runtime + backend + frontend) except for
// mxcli, which the staging tab runs from PATH as before. Saved connections are
// written to data/connections.json next to the exe.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'build');
const bundleDir = path.join(outDir, 'bundle');
const bundleFile = path.join(bundleDir, 'server.cjs');

if (!existsSync(path.join(root, 'frontend', 'dist', 'index.html'))) {
  console.error('frontend/dist is missing: run npm run build first');
  process.exit(1);
}

rmSync(bundleDir, { recursive: true, force: true });
mkdirSync(bundleDir, { recursive: true });

await build({
  entryPoints: [path.join(root, 'backend', 'src', 'server.ts')],
  outfile: bundleFile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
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

// The pkg CLI entry, run with this node directly: the .bin shim is a .cmd on
// Windows, which cannot be spawned without a shell (and quoting through one
// breaks on paths).
const pkgBin = path.join(root, 'node_modules', '@yao-pkg', 'pkg', 'lib-es5', 'bin.js');
const pkgArgs = [
  bundleFile,
  '--targets',
  'node24-win-x64',
  '--output',
  path.join(outDir, 'insertmendix.exe'),
  '--compress',
  'GZip',
  // Explicit: pkg otherwise infers its package root from the bundle's folder
  // and misses the "pkg" assets in the repository's package.json.
  '--config',
  path.join(root, 'package.json'),
];
execFileSync(process.execPath, [pkgBin, ...pkgArgs], { stdio: 'inherit', cwd: root });

console.log(`Packaged ${path.join(outDir, 'insertmendix.exe')}`);
