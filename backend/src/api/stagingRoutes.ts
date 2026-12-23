import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import express, { type Router } from 'express';
import type { ConnectionConfig, MendixDb } from '../db/MendixDb';
import type { RowValues } from '../insert/directInsert';
import { ProgressQueue } from '../jobs/progressQueue';
import { buildMxcliScript } from '../mxcli/mxcliScript';
import { readStagingColumns, stageRows, stagingTableName } from '../staging/staging';
import { type ConnectFactory, SESSION_HEADER, validateConnection } from './connectionRoutes';
import { type Checked, parseRows } from './insertRoutes';

/** What a finished mxcli process reported. */
export interface ProcessResult {
  exitCode: number;
  output: string;
}

/** Runs one executable and collects its output; injectable so tests never spawn. */
export type Exec = (command: string, args: string[]) => Promise<ProcessResult>;

export interface StagingRouterOptions {
  /** Opens the staging database for a request. */
  connect: ConnectFactory;
  /** The mxcli process runner; defaults to spawning the real mxcli. */
  exec?: Exec;
}

const execFileAsync = promisify(execFile);

/**
 * Spawns mxcli and captures stdout and stderr. A non-zero exit is a result,
 * not an error - the caller shows it - but a process that cannot start at all
 * (mxcli missing) throws.
 */
const defaultExec: Exec = async (command, args) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      windowsHide: true,
      // An import can report a lot of rows; do not fail on a full buffer.
      maxBuffer: 64 * 1024 * 1024,
    });
    return { exitCode: 0, output: stdout + stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    if (typeof failure.code !== 'number') {
      throw error;
    }
    return { exitCode: failure.code, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
};

/**
 * Runs the import script: writes the MDL to a uniquely named file in the
 * system temp directory, runs `mxcli exec <file> -p <project>`, and deletes
 * the file again - even when mxcli fails. The file is the one place the
 * script's DSN touches disk, so it lives as briefly as possible and is
 * created owner-only.
 */
export async function runMxcli(
  mdl: string,
  projectPath: string,
  exec: Exec = defaultExec,
): Promise<ProcessResult> {
  const file = join(tmpdir(), `insertmendix-${randomUUID()}.mdl`);
  try {
    await writeFile(file, mdl, { encoding: 'utf8', mode: 0o600 });
    return await exec('mxcli', ['exec', file, '-p', projectPath]);
  } finally {
    await unlink(file).catch(() => undefined);
  }
}

interface StageBody {
  staging: ConnectionConfig;
  entity: string;
  rows: RowValues[];
}

interface ScriptBody {
  staging: ConnectionConfig;
  entity: string;
  mendixEntity: string;
  projectPath: string;
}

function asRecord(body: unknown): Record<string, unknown> | undefined {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;
}

/** Validates the staging connection and entity fields shared by both bodies. */
function parseStagingFields(
  record: Record<string, unknown>,
): Checked<{ staging: ConnectionConfig; entity: string }> {
  const staging = validateConnection(record.staging);
  if (!staging.ok) {
    return { ok: false, error: `staging: ${staging.error}` };
  }
  const { entity } = record;
  if (typeof entity !== 'string' || entity === '') {
    return { ok: false, error: 'entity is required' };
  }
  return { ok: true, value: { staging: staging.config, entity } };
}

/** Validates a stage body: where to stage, which entity, and the rows. */
function parseStageBody(body: unknown): Checked<StageBody> {
  const record = asRecord(body);
  if (record === undefined) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const fields = parseStagingFields(record);
  if (!fields.ok) {
    return fields;
  }
  const rows = parseRows(record.rows);
  if (!rows.ok) {
    return rows;
  }
  return { ok: true, value: { ...fields.value, rows: rows.value } };
}

/** Validates a script/run body: the staging side plus the Mendix target. */
function parseScriptBody(body: unknown): Checked<ScriptBody> {
  const record = asRecord(body);
  if (record === undefined) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const fields = parseStagingFields(record);
  if (!fields.ok) {
    return fields;
  }
  const { mendixEntity, projectPath } = record;
  if (typeof mendixEntity !== 'string' || !mendixEntity.includes('.')) {
    return { ok: false, error: 'mendixEntity must be "Module.Entity"' };
  }
  if (typeof projectPath !== 'string' || projectPath === '') {
    return { ok: false, error: 'projectPath is required' };
  }
  return { ok: true, value: { ...fields.value, mendixEntity, projectPath } };
}

/**
 * Opens the staging database for one request, runs `work` and closes it
 * again before resolving - the connection is request-scoped, never a session.
 */
async function withStagingDb<T>(
  connect: ConnectFactory,
  config: ConnectionConfig,
  work: (db: MendixDb) => Promise<T>,
): Promise<T> {
  const db = await connect(config);
  try {
    return await work(db);
  } finally {
    await db.close().catch(() => undefined);
  }
}

/** Builds the import MDL for a body, or says why it cannot (yet). */
async function scriptFor(
  connect: ConnectFactory,
  body: ScriptBody,
): Promise<
  { ok: true; mdl: string } | { ok: false; status: number; error: string }
> {
  try {
    const columns = await withStagingDb(connect, body.staging, (db) =>
      readStagingColumns(db, stagingTableName(body.entity)),
    );
    if (columns.length === 0) {
      return {
        ok: false,
        status: 404,
        error: `Nothing staged for "${body.entity}": stage the rows first`,
      };
    }
    return {
      ok: true,
      mdl: buildMxcliScript({
        staging: body.staging,
        table: stagingTableName(body.entity),
        columns,
        mendixEntity: body.mendixEntity,
      }),
    };
  } catch {
    // The driver's message can name the host or user (and must never reach
    // the client with a password in it), so the response is deliberately
    // generic.
    return { ok: false, status: 502, error: 'Could not read from the staging database' };
  }
}

/**
 * The staging and mxcli endpoints: write rows to a staging database, build
 * the `mxcli import from` script for them, and run it.
 *
 * The staging connection travels in the request body, is used for that
 * request only and is closed before the response; nothing here logs or
 * persists it.
 */
export function createStagingRouter({ connect, exec = defaultExec }: StagingRouterOptions): Router {
  const router = express.Router();
  const stageQueue = new ProgressQueue();

  router.post('/stage', async (req, res) => {
    const parsed = parseStageBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    try {
      const result = await withStagingDb(connect, parsed.value.staging, (db) =>
        stageRows(db, parsed.value.entity, parsed.value.rows),
      );
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Could not write to the staging database' });
    }
  });

  router.post('/stage/queue', async (req, res) => {
    const parsed = parseStageBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const sessionId = req.header(SESSION_HEADER) ?? 'local';
    const { staging, entity, rows } = parsed.value;
    const job = stageQueue.enqueue({
      sessionId,
      total: rows.length,
      run: (onProgress) =>
        withStagingDb(connect, staging, (db) =>
          stageRows(db, entity, rows, { onProgress }),
        ),
      describeError: () => 'Could not write to the staging database',
    });
    res.status(202).json({ jobId: job.id, totalRows: job.total });
  });

  router.get('/stage/queue/:jobId', (req, res) => {
    const sessionId = req.header(SESSION_HEADER) ?? 'local';
    const job = stageQueue.get(req.params.jobId);
    if (job === undefined || job.sessionId !== sessionId) {
      res.status(404).json({ error: 'Unknown staging job' });
      return;
    }
    res.json(stageQueue.snapshot(job));
  });

  router.post('/mxcli/script', async (req, res) => {
    const parsed = parseScriptBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const script = await scriptFor(connect, parsed.value);
    if (!script.ok) {
      res.status(script.status).json({ error: script.error });
      return;
    }
    res.json({ mdl: script.mdl });
  });

  router.post('/mxcli/run', async (req, res) => {
    const parsed = parseScriptBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const script = await scriptFor(connect, parsed.value);
    if (!script.ok) {
      res.status(script.status).json({ error: script.error });
      return;
    }
    try {
      res.json(await runMxcli(script.mdl, parsed.value.projectPath, exec));
    } catch {
      res.status(502).json({ error: 'Could not run mxcli' });
    }
  });

  return router;
}
