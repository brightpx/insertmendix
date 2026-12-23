import express, { type Router } from 'express';
import { validateSavedConnections, type ConnectionStore } from '../connections/connectionStore';

export interface SavedConnectionRouterOptions {
  store: ConnectionStore;
}

/**
 * Saved connections persisted on the backend machine, so they survive a
 * change of port (and therefore of browser origin). The whole list is read
 * and replaced at once; nothing here logs or echoes credentials.
 */
export function createSavedConnectionRouter({ store }: SavedConnectionRouterOptions): Router {
  const router = express.Router();

  router.get('/connections', async (_req, res) => {
    try {
      res.json({ connections: await store.list() });
    } catch {
      res.status(500).json({ error: 'Could not read saved connections' });
    }
  });

  router.put('/connections', async (req, res) => {
    const parsed = validateSavedConnections(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    try {
      await store.save(parsed.connections);
      res.json({ connections: parsed.connections });
    } catch {
      res.status(500).json({ error: 'Could not save connections' });
    }
  });

  return router;
}
