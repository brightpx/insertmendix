import express from 'express';
import { createBulkRouter } from './api/bulkRoutes';
import { createConnectionRouter, type ConnectFactory } from './api/connectionRoutes';
import { createInsertRouter } from './api/insertRoutes';
import { createPatchRouter } from './api/patchRoutes';
import { SessionStore } from './api/sessionStore';
import { createSqlPatchRouter } from './api/sqlPatchRoutes';
import { createStagingRouter, type Exec } from './api/stagingRoutes';
import type { MendixDb } from './db/MendixDb';
import { MssqlMendixDb } from './db/MssqlMendixDb';
import { PgMendixDb } from './db/PgMendixDb';

export interface AppOptions {
  /**
   * Opens the database for a connection request. Defaults to a real
   * pg/mssql connection; tests inject a fake.
   */
  connect?: ConnectFactory;
  /**
   * Runs the mxcli process for the staging import. Defaults to spawning the
   * real mxcli; tests inject a fake and never run a process.
   */
  exec?: Exec;
}

/**
 * Opens a real connection and proves it works before any metadata is read:
 * both pools connect lazily, so without this probe a wrong host would only
 * surface on the first catalog query.
 */
const connectToMendixDb: ConnectFactory = async (config) => {
  const db: MendixDb =
    config.dialect === 'postgres' ? new PgMendixDb(config) : new MssqlMendixDb(config);
  try {
    await db.query('SELECT 1');
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
  return db;
};

export function createApp(options: AppOptions = {}): express.Express {
  const app = express();
  // Bulk imports upload whole .sql files as JSON text: far beyond the 100kb
  // default an ordinary request needs. This app is loopback-only.
  app.use(express.json({ limit: '50mb' }));
  app.get('/api/health', (_req, res) => res.json({ status: 'UP' }));
  // One session store shared by every route: connecting in one router is what
  // lets the others see the same database.
  const sessions = new SessionStore();
  app.use(
    '/api',
    createConnectionRouter({
      connect: options.connect ?? connectToMendixDb,
      sessions,
    }),
  );
  app.use('/api', createInsertRouter({ sessions }));
  app.use('/api', createBulkRouter({ sessions }));
  app.use('/api', createPatchRouter({ sessions }));
  app.use('/api', createSqlPatchRouter({ sessions }));
  app.use(
    '/api',
    createStagingRouter({ connect: options.connect ?? connectToMendixDb, exec: options.exec }),
  );
  // Last resort: a JSON error instead of Express's HTML page with a stack.
  app.use(
    (error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      // express.json() marks a malformed body as a SyntaxError with status 400.
      const status = (error as { status?: unknown }).status;
      if (error instanceof SyntaxError && status === 400) {
        res.status(400).json({ error: 'Invalid JSON body' });
        return;
      }
      res.status(500).json({ error: 'Internal server error' });
    },
  );
  return app;
}
