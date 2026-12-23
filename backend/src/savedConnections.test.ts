import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from './app';
import { FileConnectionStore, type SavedConnection } from './connections/connectionStore';

const entry: SavedConnection = {
  name: 'mxloan',
  value: {
    dialect: 'sqlserver',
    host: 'localhost',
    port: '1433',
    database: 'mxloan',
    user: 'sa',
    password: 'secret',
    schema: '',
  },
};

let tempDir: string | undefined;

function storeFile(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'insertmendix-connections-'));
  return path.join(tempDir, 'data', 'connections.json');
}

afterEach(() => {
  if (tempDir !== undefined) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe('FileConnectionStore', () => {
  it('returns an empty list when the file does not exist yet', async () => {
    const store = new FileConnectionStore(storeFile());
    expect(await store.list()).toEqual([]);
  });

  it('persists connections to the file across store instances', async () => {
    const file = storeFile();
    const first = new FileConnectionStore(file);
    await first.save([entry]);

    const second = new FileConnectionStore(file);
    expect(await second.list()).toEqual([entry]);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { connections: SavedConnection[] };
    expect(raw.connections).toEqual([entry]);
  });
});

describe('saved connections API', () => {
  function appWithStore(file: string) {
    return createApp({ connectionStore: new FileConnectionStore(file) });
  }

  it('replaces and returns the saved connections', async () => {
    const file = storeFile();
    const app = appWithStore(file);

    const initial = await request(app).get('/api/connections');
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({ connections: [] });

    const saved = await request(app)
      .put('/api/connections')
      .send({ connections: [entry] });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ connections: [entry] });

    const listed = await request(app).get('/api/connections');
    expect(listed.body).toEqual({ connections: [entry] });
  });

  it('rejects malformed connections with 400 and leaves the file alone', async () => {
    const file = storeFile();
    const app = appWithStore(file);

    const duplicate = await request(app)
      .put('/api/connections')
      .send({ connections: [entry, entry] });
    expect(duplicate.status).toBe(400);

    const badPort = await request(app)
      .put('/api/connections')
      .send({ connections: [{ ...entry, value: { ...entry.value, port: 1433 } }] });
    expect(badPort.status).toBe(400);

    const listed = await request(app).get('/api/connections');
    expect(listed.body).toEqual({ connections: [] });
  });
});
