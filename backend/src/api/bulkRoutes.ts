import express, { type Response, type Router } from 'express';
import { bulkImport, bulkTemplate, previewBulkImport } from '../bulk/sqlBulkImport';
import { InsertRequestError } from '../insert/directInsert';
import { connectedDb } from './connectionRoutes';
import { parseObjectId, type Checked } from './insertRoutes';
import type { SessionStore } from './sessionStore';

export interface BulkRouterOptions {
  sessions: SessionStore;
}

/** Reads the entity name from a request body. */
function readEntity(body: unknown): Checked<{ entity: string }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const { entity } = body as Record<string, unknown>;
  if (typeof entity !== 'string' || entity === '') {
    return { ok: false, error: 'entity is required' };
  }
  return { ok: true, value: { entity } };
}

/** Reads the entity and SQL text both bulk endpoints need. */
function readEntityAndSql(body: unknown): Checked<{ entity: string; sql: string }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const { entity, sql } = body as Record<string, unknown>;
  if (typeof entity !== 'string' || entity === '') {
    return { ok: false, error: 'entity is required' };
  }
  if (typeof sql !== 'string' || sql.trim() === '') {
    return { ok: false, error: 'sql is required' };
  }
  return { ok: true, value: { entity, sql } };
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
 * The bulk import endpoints: a read-only preview of an uploaded `.sql` file's
 * INSERTs for the selected entity, and the import itself - fresh Mendix ids,
 * one transaction - which requires the connected database's name typed first.
 *
 * Nothing here logs or persists connection details; the session holds the
 * open database in memory.
 */
export function createBulkRouter({ sessions }: BulkRouterOptions): Router {
  const router = express.Router();

  router.post('/bulk/template', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const parsed = readEntity(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    try {
      res.json(await bulkTemplate(db, parsed.value.entity));
    } catch (error) {
      respondError(res, error, 'Could not read from the database');
    }
  });

  router.post('/bulk/preview', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const parsed = readEntityAndSql(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    try {
      res.json(await previewBulkImport(db, parsed.value.entity, parsed.value.sql));
    } catch (error) {
      respondError(res, error, 'Could not read from the database');
    }
  });

  router.post('/bulk/import', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const parsed = readEntityAndSql(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const { systemUserId, confirmDatabaseName } = req.body as Record<string, unknown>;
    const userId = parseObjectId(systemUserId, 'systemUserId');
    if (!userId.ok) {
      res.status(400).json({ error: userId.error });
      return;
    }
    if (typeof confirmDatabaseName !== 'string') {
      res.status(400).json({ error: 'confirmDatabaseName is required' });
      return;
    }
    if (confirmDatabaseName !== db.database) {
      res.status(409).json({ error: 'confirmDatabaseName does not match the connected database' });
      return;
    }
    try {
      const result = await bulkImport(db, parsed.value.entity, parsed.value.sql, userId.value);
      res.json(result);
    } catch (error) {
      respondError(res, error, 'Could not write to the database');
    }
  });

  return router;
}
