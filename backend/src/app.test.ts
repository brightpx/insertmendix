import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from './app';
import { describe, it, expect } from 'vitest';

describe('health', () => {
  it('is up', async () => {
    const res = await request(createApp()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'UP' });
  });

  it('serves the built frontend on the API port, without swallowing API 404s', async () => {
    const staticDir = mkdtempSync(path.join(tmpdir(), 'insertmendix-static-'));
    try {
      writeFileSync(path.join(staticDir, 'index.html'), '<html>insertmendix shell</html>');
      const app = createApp({ staticDir });

      const root = await request(app).get('/');
      expect(root.status).toBe(200);
      expect(root.text).toContain('insertmendix shell');
      expect(root.headers['content-type']).toMatch(/text\/html/);
      expect(root.headers['cache-control']).toBe('no-cache');

      const spaPath = await request(app).get('/some/client/route');
      expect(spaPath.status).toBe(200);
      expect(spaPath.text).toContain('insertmendix shell');

      const apiMissing = await request(app).get('/api/not-a-route');
      expect(apiMissing.status).toBe(404);
      expect(apiMissing.text).not.toContain('insertmendix shell');
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
    }
  });
});
