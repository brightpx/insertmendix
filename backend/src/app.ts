import { existsSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createBulkRouter } from './api/bulkRoutes';
import { createConnectionRouter, type ConnectFactory } from './api/connectionRoutes';
import { createConsoleRouter } from './api/consoleRoutes';
import { createInsertRouter } from './api/insertRoutes';
import { createPatchRouter } from './api/patchRoutes';
import { createSavedConnectionRouter } from './api/savedConnectionRoutes';
import { SessionStore } from './api/sessionStore';
import {
  defaultConnectionsFile,
  FileConnectionStore,
  type ConnectionStore,
} from './connections/connectionStore';
import { createSqlPatchRouter } from './api/sqlPatchRoutes';
import { createStagingRouter, type Exec } from './api/stagingRoutes';
import type { MendixDb } from './db/MendixDb';
import { MssqlMendixDb } from './db/MssqlMendixDb';
import { PgMendixDb } from './db/PgMendixDb';
import { InsertQueue } from './insert/insertQueue';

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
  /**
   * The built frontend directory to serve on the same port as the API. When
   * omitted (tests) only the API is served.
   */
  staticDir?: string;
  /**
   * Where saved connections live. Defaults to the JSON file under `data/`
   * (independent of the browser origin); tests inject one backed by a temp file.
   */
  connectionStore?: ConnectionStore;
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
    createSavedConnectionRouter({
      store: options.connectionStore ?? new FileConnectionStore(defaultConnectionsFile()),
    }),
  );
  app.use(
    '/api',
    createConnectionRouter({
      connect: options.connect ?? connectToMendixDb,
      sessions,
    }),
  );
  // One serial write queue per app: queued inserts and bulk imports wait in
  // line together instead of competing for the same sequence and database.
  const insertQueue = new InsertQueue();
  app.use('/api', createInsertRouter({ sessions, queue: insertQueue }));
  app.use('/api', createBulkRouter({ sessions, queue: insertQueue }));
  app.use('/api', createPatchRouter({ sessions }));
  app.use('/api', createSqlPatchRouter({ sessions }));
  app.use('/api', createConsoleRouter({ sessions }));
  app.use(
    '/api',
    createStagingRouter({ connect: options.connect ?? connectToMendixDb, exec: options.exec }),
  );

  if (options.staticDir !== undefined) {
    const staticDir = options.staticDir;
    const indexPath = path.join(staticDir, 'index.html');
    // Frontend and API share one port: built assets first, then the SPA shell
    // for every other GET path. API paths never fall back to HTML.
    app.use(
      express.static(staticDir, {
        setHeaders: (res, filePath) => {
          if (path.basename(filePath) === 'index.html') {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path === '/api' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      if (!existsSync(indexPath)) {
        res.status(503).type('text/plain').send('Frontend build not found. Run: npm run build');
        return;
      }
      // The hashed assets can cache forever, but the shell must revalidate so
      // a reload always picks up the latest build (and its new asset hashes).
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexPath);
    });
  }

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
