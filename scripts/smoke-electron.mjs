// Smoke test for the Electron desktop shell: launches the app (source run via
// the local electron binary, or a packaged exe with `--exe <path>`), waits for
// the smoke hook in electron/main.cjs to write its probe and checks it.
//
//   npm run electron:smoke
//   node scripts/smoke-electron.mjs --exe release/win-unpacked/insertmendix.exe
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const exeIndex = argv.indexOf('--exe');
const packagedExe = exeIndex >= 0 ? path.resolve(argv[exeIndex + 1] ?? '') : null;
const electronBin = path.join(
  root,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron',
);
const exe = packagedExe ?? electronBin;

if (!existsSync(exe)) {
  console.error(`Electron executable not found: ${exe}`);
  process.exit(1);
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'insertmendix-smoke-'));
const resultFile = path.join(tempDir, 'result.json');
const env = { ...process.env, INSERTMENDIX_SMOKE_FILE: resultFile };
const child = packagedExe
  ? spawn(exe, [], { env, stdio: 'ignore' })
  : spawn(exe, ['.'], { cwd: root, env, stdio: 'ignore' });

const timeout = setTimeout(() => {
  child.kill();
  console.error(`Timed out waiting for the Electron smoke hook (${exe})`);
  rmSync(tempDir, { recursive: true, force: true });
  process.exit(1);
}, 30000);

child.on('exit', (code) => {
  clearTimeout(timeout);
  let result = null;
  try {
    if (existsSync(resultFile)) result = JSON.parse(readFileSync(resultFile, 'utf8'));
  } catch {
    result = null;
  }
  rmSync(tempDir, { recursive: true, force: true });
  console.log(JSON.stringify(result, null, 2));
  if (code !== 0 || result?.ok !== true) {
    console.error(`Electron smoke check failed (exit ${String(code)})`);
    process.exit(1);
  }
});
