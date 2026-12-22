import express, { type Response, type Router } from 'express';
import {
  patchTable,
  PatchRequestError,
  previewPatch,
} from '../patch/patchTable';
import { connectedDb } from './connectionRoutes';
import type { SessionStore } from './sessionStore';

export interface PatchRouterOptions {
  sessions: SessionStore;
}

/** The entity name from a request body, or undefined when it is missing. */
function readEntity(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const { entity } = body as Record<string, unknown>;
  return typeof entity === 'string' && entity !== '' ? entity : undefined;
}

/** Maps a failure to its response: request problems keep their status. */
function respondError(res: Response, error: unknown, fallback: string): void {
  if (error instanceof PatchRequestError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  res.status(502).json({ error: fallback });
}

/**
 * The patch endpoints: a read-only scan of one entity table's ids, and the
 * repair that requires the connected database's name to be typed first.
 *
 * Nothing here logs or persists connection details; the session holds the
 * open database in memory.
 */
export function createPatchRouter({ sessions }: PatchRouterOptions): Router {
  const router = express.Router();

  router.post('/patch/preview', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const entity = readEntity(req.body);
    if (entity === undefined) {
      res.status(400).json({ error: 'entity is required' });
      return;
    }
    try {
      const preview = await previewPatch(db, entity);
      res.json({
        checked: preview.checked,
        invalid: preview.invalid.map((row) => ({
          id: row.id,
          problems: row.problems,
          // JSON has no bigint: 64-bit ids go out as strings so no digit is lost.
          newId: row.newId === null ? null : row.newId.toString(),
        })),
      });
    } catch (error) {
      respondError(res, error, 'Could not read from the database');
    }
  });

  router.post('/patch/run', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const body = req.body as Record<string, unknown> | null;
    const entity = readEntity(req.body);
    if (entity === undefined) {
      res.status(400).json({ error: 'entity is required' });
      return;
    }
    const confirmDatabaseName = body?.confirmDatabaseName;
    if (typeof confirmDatabaseName !== 'string') {
      res.status(400).json({ error: 'confirmDatabaseName is required' });
      return;
    }
    try {
      const result = await patchTable(db, entity, confirmDatabaseName);
      res.json(result);
    } catch (error) {
      respondError(res, error, 'Could not write to the database');
    }
  });

  return router;
}
