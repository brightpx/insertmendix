import express, { type Response, type Router } from 'express';
import { PatchRequestError } from '../patch/patchTable';
import { patchSql, runSqlPatch } from '../patch/sqlPatcher';
import { connectedDb } from './connectionRoutes';
import type { SessionStore } from './sessionStore';

export interface SqlPatchRouterOptions {
  sessions: SessionStore;
}

/** The SQL text from a request body, or undefined when it is missing. */
function readSql(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const { sql } = body as Record<string, unknown>;
  return typeof sql === 'string' && sql.trim() !== '' ? sql : undefined;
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
 * The SQL file patch endpoints: a read-only rewrite of the Mendix ids in an
 * uploaded file, and the optional execution of the patched file that requires
 * the connected database's name to be typed first.
 *
 * Nothing here logs or persists connection details; the session holds the
 * open database in memory.
 */
export function createSqlPatchRouter({ sessions }: SqlPatchRouterOptions): Router {
  const router = express.Router();

  router.post('/sql/patch', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const sql = readSql(req.body);
    if (sql === undefined) {
      res.status(400).json({ error: 'sql is required' });
      return;
    }
    try {
      const result = await patchSql(db, sql);
      res.json({
        patchedSql: result.patchedSql,
        // JSON has no bigint: 64-bit ids go out as strings so no digit is lost.
        mapping: result.mapping.map((entry) => ({
          entity: entry.entity,
          oldId: entry.oldId,
          newId: entry.newId,
        })),
        unparsed: result.unparsed,
      });
    } catch (error) {
      respondError(res, error, 'Could not read from the database');
    }
  });

  router.post('/sql/patch/run', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const body = req.body as Record<string, unknown> | null;
    const sql = readSql(req.body);
    if (sql === undefined) {
      res.status(400).json({ error: 'sql is required' });
      return;
    }
    const confirmDatabaseName = body?.confirmDatabaseName;
    if (typeof confirmDatabaseName !== 'string') {
      res.status(400).json({ error: 'confirmDatabaseName is required' });
      return;
    }
    try {
      const result = await runSqlPatch(db, sql, confirmDatabaseName);
      res.json({ executed: result.executed });
    } catch (error) {
      respondError(res, error, 'Could not write to the database');
    }
  });

  return router;
}
