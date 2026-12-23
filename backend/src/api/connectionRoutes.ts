import express, { type Request, type Response, type Router } from 'express';
import type { ConnectionConfig, MendixDb } from '../db/MendixDb';
import { entityDetail, listEntities, listSystemUsers } from '../metadata/metadata';
import type { SessionStore } from './sessionStore';

/**
 * Opens a database for a connection request. Injectable so tests (and any
 * other caller) can substitute a fake and never touch a real database.
 */
export type ConnectFactory = (config: ConnectionConfig) => Promise<MendixDb>;

export interface ConnectionRouterOptions {
  connect: ConnectFactory;
  sessions: SessionStore;
}

/** The header the frontend uses to keep its in-memory session. */
export const SESSION_HEADER = 'x-session-id';

type Validation = { ok: true; config: ConnectionConfig } | { ok: false; error: string };

function asRecord(body: unknown): Record<string, unknown> | undefined {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;
}

/** A port is a whole number 1-65535: the frontend sends it, nothing defaults it. */
function parsePort(value: unknown): number | undefined {
  const port = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  return port;
}

/** Validates a connect body, naming the first field that is wrong. */
export function validateConnection(body: unknown): Validation {
  const record = asRecord(body);
  if (record === undefined) {
    return { ok: false, error: 'body must be a JSON object' };
  }

  const { dialect, host, port, database, user, password, schema } = record;
  if (dialect !== 'postgres' && dialect !== 'sqlserver') {
    return { ok: false, error: 'dialect must be "postgres" or "sqlserver"' };
  }
  if (typeof host !== 'string' || host === '') {
    return { ok: false, error: 'host is required' };
  }
  const portNumber = parsePort(port);
  if (portNumber === undefined) {
    return { ok: false, error: 'port must be an integer between 1 and 65535' };
  }
  if (typeof database !== 'string' || database === '') {
    return { ok: false, error: 'database is required' };
  }
  if (typeof user !== 'string' || user === '') {
    return { ok: false, error: 'user is required' };
  }
  if (typeof password !== 'string') {
    return { ok: false, error: 'password is required' };
  }
  if (schema !== undefined && typeof schema !== 'string') {
    return { ok: false, error: 'schema must be a string when given' };
  }

  return {
    ok: true,
    config: {
      dialect,
      host,
      port: portNumber,
      database,
      user,
      password,
      ...(typeof schema === 'string' && schema !== '' ? { schema } : {}),
    },
  };
}

function sessionId(req: Request): string | undefined {
  const value = req.header(SESSION_HEADER);
  return value === undefined || value === '' ? undefined : value;
}

/**
 * The session's database, or undefined after answering 409. A missing session
 * header is the same situation as a session that never connected.
 */
export function connectedDb(
  req: Request,
  res: Response,
  sessions: SessionStore,
): MendixDb | undefined {
  const id = sessionId(req);
  const db = id === undefined ? undefined : sessions.get(id);
  if (db === undefined) {
    res.status(409).json({ error: 'Not connected' });
    return undefined;
  }
  return db;
}

/**
 * The connection and catalog endpoints: open a Mendix database for a session,
 * then list entities and read one entity's detail from it.
 *
 * Credentials only ever travel from the request body into the driver's pool;
 * they are never stored in the session (only the pool is), logged, or echoed
 * back in an error message.
 */
export function createConnectionRouter({ connect, sessions }: ConnectionRouterOptions): Router {
  const router = express.Router();

  router.post('/connect', async (req, res) => {
    const id = sessionId(req);
    if (id === undefined) {
      res.status(400).json({ error: `${SESSION_HEADER} header is required` });
      return;
    }

    const parsed = validateConnection(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    let db: MendixDb | undefined;
    try {
      db = await connect(parsed.config);
      const entities = await listEntities(db);
      await sessions.set(id, db);
      res.json({ ok: true, entities });
    } catch {
      // The driver's message can name the host or user (and must never reach
      // the client with a password in it), so the response is deliberately
      // generic.
      if (db !== undefined) {
        await db.close().catch(() => undefined);
      }
      res.status(502).json({ error: 'Could not connect to the database' });
    }
  });

  /**
   * Tests a connection without opening a session: it proves the settings can
   * reach the database, then closes. The active session (if any) is untouched,
   * so drafting a new connection cannot drop the one in use.
   */
  router.post('/connect/test', async (req, res) => {
    const parsed = validateConnection(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    let db: MendixDb | undefined;
    try {
      db = await connect(parsed.config);
      await db.query('SELECT 1');
      await db.close();
      res.json({ ok: true });
    } catch {
      // Same generic refusal as /connect: driver errors can name the host/user.
      if (db !== undefined) {
        await db.close().catch(() => undefined);
      }
      res.status(502).json({ error: 'Could not connect to the database' });
    }
  });

  /**
   * Lazy System.User lookup for the user picker: `?search=&limit=&offset=`.
   * Invalid numbers fall back to defaults; listSystemUsers clamps the page.
   */
  /**
   * Whether this browser session still has an open database on the server.
   * A backend restart empties the in-memory session store, so the UI polls
   * this to drop its stale "Connected" state.
   */
  router.get('/session', (req, res) => {
    const id = sessionId(req);
    const db = id === undefined ? undefined : sessions.get(id);
    res.json({ connected: db !== undefined, ...(db === undefined ? {} : { database: db.database }) });
  });

  router.get('/system-users', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const readNumber = (value: unknown, fallback: number): number => {
      if (typeof value !== 'string' || value.trim() === '') return fallback;
      const parsed = Number(value);
      return Number.isInteger(parsed) ? parsed : fallback;
    };
    const limit = readNumber(req.query.limit, 20);
    const offset = readNumber(req.query.offset, 0);
    try {
      res.json(await listSystemUsers(db, { search, limit, offset }));
    } catch {
      res.status(502).json({ error: 'Could not read from the database' });
    }
  });

  router.get('/entities', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    try {
      res.json(await listEntities(db));
    } catch {
      res.status(502).json({ error: 'Could not read from the database' });
    }
  });

  router.get('/entities/:name', async (req, res) => {
    const db = connectedDb(req, res, sessions);
    if (db === undefined) {
      return;
    }
    const name = req.params.name;
    try {
      // entityDetail cannot distinguish "unknown entity" from a database
      // failure, so existence is checked against the catalog first.
      const entities = await listEntities(db);
      if (!entities.some((entity) => entity.entityName === name)) {
        res.status(404).json({ error: `Unknown entity "${name}"` });
        return;
      }
      const detail = await entityDetail(db, name);
      res.json({
        ...detail,
        // JSON has no bigint: 64-bit ids go out as strings so every digit
        // survives the trip to the browser.
        shortId: detail.shortId.toString(),
        objectSequence: detail.objectSequence.toString(),
      });
    } catch {
      res.status(502).json({ error: 'Could not read from the database' });
    }
  });

  return router;
}
