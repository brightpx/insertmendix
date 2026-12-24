/**
 * Insert rows into a Mendix entity with auto-generated Mendix object ids.
 *
 * Mendix id algorithm (backend/src/ids/mendixId.ts):
 *
 *   id = (shortId << 48) | (sequence << 7) | random
 *        \-- 16 bit --/   \- 41 bit -/     \- 7 bit -/
 *
 * - shortId:    per-entity constant from
 *               mendixsystem$entityidentifier.short_id
 * - sequence:   mendixsystem$entityidentifier.object_sequence - the NEXT FREE
 *               sequence (not max(id)+1: deletes leave gaps, and the runtime
 *               shares this counter). Each row takes sequence, sequence+1, ...
 * - random:     0..127, uniqueness comes from the sequence, not this suffix.
 *
 * Ids exceed 2^53, so they are bigint end to end. The SQL equivalent:
 *   SQL Server: CAST(short_id AS bigint) * 281474976710656  -- 2^48
 *             + CAST(seq AS bigint) * 128                  -- 2^7
 *             + ABS(CHECKSUM(NEWID())) % 128
 *   PostgreSQL: (short_id::bigint << 48) | (seq::bigint << 7)
 *             | floor(random() * 128)::bigint
 * A raw-SQL version must read and advance object_sequence in the same
 * transaction as the INSERTs (e.g. WITH (UPDLOCK, HOLDLOCK) on SQL Server,
 * SELECT ... FOR UPDATE on PostgreSQL) - this script does exactly that via
 * directInsert(), which also fills the managed columns (created/changed date,
 * owner/changed-by, mxobjectversion) and any AutoNumber attributes.
 *
 * WARNING: stop the Mendix app before --execute. The runtime allocates ids
 * from the same object_sequence; inserting while it runs risks collisions.
 *
 * Usage (default is a read-only dry run that only previews):
 *
 *   npx tsx scripts/insert-auto-id.ts --entity <EntityName> \
 *     --rows rows.json [--connection <saved-name>] [--system-user-id <id>]
 *
 *   npx tsx scripts/insert-auto-id.ts --entity <EntityName> \
 *     --row '{"Name":"Alice"}' --dry-run
 *
 *   npx tsx scripts/insert-auto-id.ts --entity <EntityName> --rows rows.json \
 *     --system-user-id <id> --execute --confirm-db <database-name>
 *
 * rows.json: a JSON array of { AttributeName: value } objects (or { rows: [...] }).
 * Empty/missing values mean "not set".
 *
 * Connection resolution, first hit wins (passwords are never printed):
 *   1. --connection <name>  data/connections.json (the web app's saved list)
 *   2. MX_DIALECT/MX_HOST/MX_PORT/MX_DATABASE/MX_USER/MX_PASSWORD[/MX_SCHEMA]
 *   3. .env at the repo root (host/port/database/username/password, SQL Server)
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConnectionConfig } from '../backend/src/db/MendixDb';
import { PgMendixDb } from '../backend/src/db/PgMendixDb';
import { MssqlMendixDb } from '../backend/src/db/MssqlMendixDb';
import { decodeId } from '../backend/src/ids/mendixId';
import { directInsert, previewInsert, type RowValues } from '../backend/src/insert/directInsert';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `Usage:
  npx tsx scripts/insert-auto-id.ts --entity <EntityName> (--rows <file.json> | --row '<json>') [options]

Options:
  --entity <name>         Mendix entity name, e.g. System.User (required)
  --rows <file.json>      JSON file: [{ "Name": "Alice" }, ...] or { "rows": [...] }
  --row <json>            One row inline, e.g. '{"Name":"Alice"}' (object or array)
  --connection <name>     Saved connection from data/connections.json
  --system-user-id <id>   Mendix user id for owner/changed-by (required to execute)
  --dry-run               Preview ids + SQL only, write nothing (this is the default)
  --execute               Insert inside one transaction (needs --confirm-db)
  --confirm-db <name>     Must match the connected database name exactly
  --help                  Show this help`;

/** Parses `--key value` / `--flag` arguments (no dependencies). */
function parseArgs(argv: string[]): Map<string, string | true> {
  const args = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument "${arg}" (see --help)`);
    const eq = arg.indexOf('=');
    if (eq !== -1) args.set(arg.slice(2, eq), arg.slice(eq + 1));
    else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--')) args.set(arg.slice(2), argv[(i += 1)]!);
    else args.set(arg.slice(2), true);
  }
  return args;
}

function stringArg(args: Map<string, string | true>, key: string): string | undefined {
  const value = args.get(key);
  if (value === undefined) return undefined;
  if (value === true) throw new Error(`--${key} needs a value (see --help)`);
  return value;
}

/** Normalizes parsed JSON rows to the string-cell shape directInsert expects. */
function toRows(value: unknown): RowValues[] {
  const list = Array.isArray(value)
    ? value
    : value !== null && typeof value === 'object' && Array.isArray((value as { rows?: unknown }).rows)
      ? (value as { rows: unknown[] }).rows
      : [value];
  return list.map((row, index) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Row ${index + 1} must be a JSON object of attribute values`);
    }
    const cells: RowValues = {};
    for (const [name, cell] of Object.entries(row as Record<string, unknown>)) {
      if (cell === null || cell === undefined) cells[name] = '';
      else if (typeof cell === 'boolean') cells[name] = cell ? 'true' : 'false';
      else if (typeof cell === 'number' || typeof cell === 'string') cells[name] = String(cell);
      else throw new Error(`Row ${index + 1} attribute "${name}" must be a scalar, not ${typeof cell}`);
    }
    return cells;
  });
}

interface SavedConnection {
  name: string;
  value: { dialect: 'postgres' | 'sqlserver'; host: string; port: string; database: string; user: string; password: string; schema?: string };
}

/** Reads the web app's saved connections (data/connections.json), names only in errors. */
function savedConnections(): SavedConnection[] {
  const file = resolve(repoRoot, 'data', 'connections.json');
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { connections?: SavedConnection[] };
  return parsed.connections ?? [];
}

/** Minimal KEY=value parser for the root .env (no interpolation, quotes stripped). */
function readDotEnv(): Map<string, string> {
  const file = resolve(repoRoot, '.env');
  const values = new Map<string, string>();
  if (!existsSync(file)) return values;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([^#=\s]+)\s*=\s*(.*)$/);
    if (match) values.set(match[1]!, match[2]!.trim().replace(/^(['"])(.*)\1$/, '$2'));
  }
  return values;
}

/** Resolves the connection config without ever printing the password. */
function resolveConnection(name: string | undefined): ConnectionConfig {
  if (name !== undefined) {
    const saved = savedConnections().find((c) => c.name === name);
    if (saved === undefined) {
      const names = savedConnections().map((c) => c.name).join(', ') || '(none saved)';
      throw new Error(`No saved connection named "${name}". Saved: ${names}`);
    }
    const v = saved.value;
    return { dialect: v.dialect, host: v.host, port: Number(v.port), database: v.database, user: v.user, password: v.password, ...(v.schema ? { schema: v.schema } : {}) };
  }

  if (process.env.MX_HOST !== undefined) {
    const config: ConnectionConfig = {
      dialect: process.env.MX_DIALECT === 'postgres' ? 'postgres' : 'sqlserver',
      host: process.env.MX_HOST,
      port: Number(process.env.MX_PORT ?? (process.env.MX_DIALECT === 'postgres' ? 5432 : 1433)),
      database: process.env.MX_DATABASE ?? '',
      user: process.env.MX_USER ?? '',
      password: process.env.MX_PASSWORD ?? '',
      ...(process.env.MX_SCHEMA ? { schema: process.env.MX_SCHEMA } : {}),
    };
    if (!config.database || !config.user || !config.password) {
      throw new Error('MX_HOST set but MX_DATABASE/MX_USER/MX_PASSWORD incomplete');
    }
    return config;
  }

  const env = readDotEnv();
  if (env.has('database')) {
    return {
      dialect: 'sqlserver',
      host: env.get('host') ?? 'localhost',
      port: Number(env.get('port') ?? 1433),
      database: env.get('database')!,
      user: env.get('username') ?? '',
      password: env.get('password') ?? '',
    };
  }

  const names = savedConnections().map((c) => c.name).join(', ') || '(none)';
  throw new Error(`No connection found: pass --connection <name> (saved: ${names}), set MX_* env vars, or add a root .env`);
}

function describeIds(ids: bigint[]): void {
  for (const id of ids) {
    const d = decodeId(id);
    console.log(`  id=${id}  shortId=${d.shortId} sequence=${d.sequence} random=${d.random}`);
  }
}

/** JSON.stringify replacer that keeps bigint/Date params readable. */
function replacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  return value;
}

async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.has('help') || args.has('h')) {
    console.log(HELP);
    return;
  }

  const entity = stringArg(args, 'entity');
  if (entity === undefined) throw new Error('--entity is required (see --help)');

  const rowsFile = stringArg(args, 'rows');
  const rowJson = stringArg(args, 'row');
  if ((rowsFile === undefined) === (rowJson === undefined)) {
    throw new Error('Pass exactly one of --rows <file.json> or --row <json> (see --help)');
  }
  const rows = toRows(JSON.parse(rowsFile !== undefined ? readFileSync(rowsFile, 'utf8') : rowJson!) as unknown);
  if (rows.length === 0) throw new Error('At least one row is required');

  const execute = args.has('execute');
  const systemUserRaw = stringArg(args, 'system-user-id');
  const systemUserId = systemUserRaw === undefined ? undefined : /^\d+$/.test(systemUserRaw.trim()) ? BigInt(systemUserRaw.trim()) : undefined;
  if (systemUserRaw !== undefined && systemUserId === undefined) {
    throw new Error(`--system-user-id must be a numeric Mendix id, got "${systemUserRaw}"`);
  }

  const config = resolveConnection(stringArg(args, 'connection'));
  const db = config.dialect === 'postgres' ? new PgMendixDb(config) : new MssqlMendixDb(config);
  try {
    console.log(`${config.dialect} ${config.host}:${config.port}/${config.database}  entity=${entity}  rows=${rows.length}`);

    if (!execute) {
      const plan = await previewInsert(db, entity, rows, systemUserId);
      console.log('Generated ids (shortId << 48 | sequence << 7 | random):');
      describeIds(plan.ids);
      for (const statement of [...plan.statements, ...plan.sequenceUpdates]) {
        console.log(`\n${statement.sql}\nparams: ${JSON.stringify(statement.params, replacer)}`);
      }
      console.log('\nDry run only - nothing inserted. Re-run with --execute --confirm-db <db> (stop the Mendix app first).');
      return;
    }

    const confirmDb = stringArg(args, 'confirm-db');
    if (confirmDb !== db.database) {
      throw new Error(`--confirm-db "${confirmDb ?? ''}" does not match connected database "${db.database}" - refusing to insert`);
    }
    if (systemUserId === undefined) throw new Error('--system-user-id is required with --execute (owner/changed-by)');
    console.log('Stop the Mendix app before executing - it allocates from the same object_sequence.');

    const result = await directInsert(db, entity, rows, systemUserId);
    console.log(`Inserted ${result.inserted} row(s). Generated ids:`);
    describeIds(result.ids);
  } finally {
    await db.close().catch(() => undefined);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
