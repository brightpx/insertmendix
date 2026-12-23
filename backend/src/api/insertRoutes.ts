import express, { type Response, type Router } from 'express';
import {
  directInsert,
  InsertRequestError,
  type InsertPlan,
  previewInsert,
  type RowValues,
} from '../insert/directInsert';
import { InsertQueue } from '../insert/insertQueue';
import { connectedDb, SESSION_HEADER } from './connectionRoutes';
import type { SessionStore } from './sessionStore';

export interface InsertRouterOptions {
  sessions: SessionStore;
  /** Shared serial queue so direct inserts and bulk imports run one at a time. */
  queue?: InsertQueue;
}

/** The largest Mendix object id: a signed 64-bit integer. */
const MAX_OBJECT_ID = 9223372036854775807n;

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

interface InsertBody {
  entity: string;
  rows: RowValues[];
  systemUserId?: bigint;
  confirmDatabaseName?: string;
}

function asRecord(body: unknown): Record<string, unknown> | undefined {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;
}

/** Reads the rows as an array of attribute name -> string value objects. */
export function parseRows(value: unknown): Checked<RowValues[]> {
  if (!Array.isArray(value)) {
    return { ok: false, error: 'rows must be an array' };
  }
  if (value.length === 0) {
    return { ok: false, error: 'rows must contain at least one row' };
  }
  const rows: RowValues[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { ok: false, error: `rows[${index}] must be an object` };
    }
    const row: RowValues = {};
    for (const [key, cell] of Object.entries(entry)) {
      if (typeof cell !== 'string') {
        return { ok: false, error: `rows[${index}].${key} must be a string` };
      }
      row[key] = cell;
    }
    rows.push(row);
  }
  return { ok: true, value: rows };
}

/** A Mendix id travels as a decimal string: a JSON number cannot hold 64 bits. */
export function parseObjectId(value: unknown, field: string): Checked<bigint> {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return { ok: false, error: `${field} must be a decimal string` };
  }
  const id = BigInt(value);
  if (id > MAX_OBJECT_ID) {
    return { ok: false, error: `${field} is out of range` };
  }
  return { ok: true, value: id };
}

/**
 * Validates a preview or insert body. The confirmation fields are only
 * required for the insert itself; the preview may fill the owner columns with
 * a system user id when the caller has one.
 */
function validateBody(body: unknown, needsConfirmation: boolean): Checked<InsertBody> {
  const record = asRecord(body);
  if (record === undefined) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const { entity, rows, systemUserId, confirmDatabaseName } = record;
  if (typeof entity !== 'string' || entity === '') {
    return { ok: false, error: 'entity is required' };
  }
  const parsedRows = parseRows(rows);
  if (!parsedRows.ok) {
    return parsedRows;
  }

  let userId: bigint | undefined;
  if (systemUserId !== undefined) {
    const parsed = parseObjectId(systemUserId, 'systemUserId');
    if (!parsed.ok) return parsed;
    userId = parsed.value;
  } else if (needsConfirmation) {
    return { ok: false, error: 'systemUserId is required' };
  }

  let confirmation: string | undefined;
  if (confirmDatabaseName !== undefined) {
    if (typeof confirmDatabaseName !== 'string') {
      return { ok: false, error: 'confirmDatabaseName must be a string' };
    }
    confirmation = confirmDatabaseName;
  } else if (needsConfirmation) {
    return { ok: false, error: 'confirmDatabaseName is required' };
  }

  return {
    ok: true,
    value: {
      entity,
      rows: parsedRows.value,
      systemUserId: userId,
      confirmDatabaseName: confirmation,
    },
  };
}

/** One JSON body for a plan: the SQL text, its parameters and the snapshot ids. */
function previewResponse(plan: InsertPlan): { sql: string; params: unknown[]; ids: string[] } {
  // Statements are chunked; each one numbers its own placeholders from 1, so
  // `sql` keeps them in execution order and `params` is flattened alongside.
  const statements = [...plan.statements, ...plan.sequenceUpdates];
  return {
    sql: statements.map((statement) => statement.sql).join(';\n\n'),
    params: statements.flatMap((statement) => statement.params),
    // JSON has no bigint: 64-bit ids go out as strings so no digit is lost.
    ids: plan.ids.map(String),
  };
}

/** Maps a failure to its response: request problems keep their status. */
function respondError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof InsertRequestError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  res.status(502).json({ error: fallback });
}

/**
 * The insert endpoints: a read-only SQL preview, and the direct insert that
 * requires the connected database's name to be typed first.
 *
 * Nothing here logs or persists connection details; the session holds the
 * open database in memory.
 */
export function createInsertRouter({
  sessions,
  queue = new InsertQueue(),
}: InsertRouterOptions): Router {
  const router = express.Router();

  router.post('/sql/preview', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const parsed = validateBody(req.body, false);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    try {
      const plan = await previewInsert(
        db,
        parsed.value.entity,
        parsed.value.rows,
        parsed.value.systemUserId,
      );
      res.json(previewResponse(plan));
    } catch (error) {
      respondError(res, error, 'Could not read from the database');
    }
  });

  router.post('/insert', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const parsed = validateBody(req.body, true);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (parsed.value.confirmDatabaseName !== db.database) {
      res.status(409).json({ error: 'confirmDatabaseName does not match the connected database' });
      return;
    }
    try {
      const result = await directInsert(
        db,
        parsed.value.entity,
        parsed.value.rows,
        // validateBody guarantees it when needsConfirmation is set.
        parsed.value.systemUserId!,
      );
      res.json({ inserted: result.inserted, ids: result.ids.map(String) });
    } catch (error) {
      respondError(res, error, 'Could not write to the database');
    }
  });

  /**
   * Queued direct insert: validates exactly like /insert, then hands the work
   * to the serial queue and returns a job id to poll. The rows still go in one
   * transaction with the sequence advance when the job's turn comes.
   */
  router.post('/insert/queue', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const parsed = validateBody(req.body, true);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (parsed.value.confirmDatabaseName !== db.database) {
      res.status(409).json({ error: 'confirmDatabaseName does not match the connected database' });
      return;
    }
    const id = req.header(SESSION_HEADER);
    if (id === undefined || id === '') {
      res.status(400).json({ error: `${SESSION_HEADER} header is required` });
      return;
    }
    const entity = parsed.value.entity;
    const rows = parsed.value.rows;
    const systemUserId = parsed.value.systemUserId!;
    const job = queue.enqueue({
      sessionId: id,
      totalRows: rows.length,
      run: (onProgress) =>
        directInsert(db, entity, rows, systemUserId, { onProgress }),
    });
    res.status(202).json({ jobId: job.id, totalRows: job.totalRows });
  });

  router.get('/insert/queue/:jobId', (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const id = req.header(SESSION_HEADER);
    const job = queue.get(req.params.jobId);
    if (job === undefined || id === undefined || job.sessionId !== id) {
      res.status(404).json({ error: 'Unknown insert job' });
      return;
    }
    res.json(queue.snapshot(job));
  });

  return router;
}
