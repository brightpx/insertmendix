import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { fakeMendixDb, type FakeMendixDb } from '../db/fakeMendixDb';

const header = { 'x-session-id': 'session-1' };

const connection = {
  dialect: 'postgres',
  host: 'localhost',
  port: 5432,
  database: 'mendix',
  user: 'mx',
  password: 'secret',
};

/**
 * A fake Mendix database that answers every metadata read the catalog
 * endpoints make for one entity, Customer.
 */
function catalogFake(): FakeMendixDb {
  return fakeMendixDb(
    new Map([
      [
        /FROM mendixsystem\$entity\b/,
        [{ entity_name: 'Customer', table_name: 'customer', superentity_id: null }],
      ],
      [
        /FROM mendixsystem\$attribute/,
        [
          {
            attribute_name: 'Name',
            column_name: 'name',
            type: 3,
            length: 200,
            is_auto_number: false,
          },
        ],
      ],
      [
        /FROM information_schema\.columns/,
        [{ column_name: 'name', data_type: 'character varying' }],
      ],
      [/FROM mendixsystem\$association/, []],
      [/FROM mendixsystem\$entityidentifier/, [{ short_id: '95', object_sequence: '3' }]],
    ]),
  );
}

describe('connection and catalog API', () => {
  it('connects and returns entities', async () => {
    const app = createApp({ connect: async () => catalogFake() });

    const res = await request(app).post('/api/connect').set(header).send(connection);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      entities: [{ entityName: 'Customer', tableName: 'customer', specialization: false }],
    });

    const list = await request(app).get('/api/entities').set(header);
    expect(list.status).toBe(200);
    expect(list.body).toEqual(res.body.entities);
  });

  it('rejects a bad body with 400', async () => {
    let connectCalls = 0;
    const app = createApp({
      connect: async () => {
        connectCalls += 1;
        return catalogFake();
      },
    });

    const res = await request(app)
      .post('/api/connect')
      .set(header)
      .send({ ...connection, dialect: 'mysql' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.any(String) });
    expect(connectCalls).toBe(0);
  });

  it('requires a port', async () => {
    const app = createApp({ connect: async () => catalogFake() });
    const { port: _port, ...withoutPort } = connection;

    const res = await request(app).post('/api/connect').set(header).send(withoutPort);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.stringMatching(/port/) });
  });

  it('requires a session id', async () => {
    const app = createApp({ connect: async () => catalogFake() });

    const res = await request(app).post('/api/connect').send(connection);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.any(String) });
  });

  it('rejects malformed JSON with 400', async () => {
    const app = createApp({ connect: async () => catalogFake() });

    const res = await request(app)
      .post('/api/connect')
      .set(header)
      .set('Content-Type', 'application/json')
      .send('{"dialect":');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.any(String) });
  });

  it('returns 409 before connect', async () => {
    const app = createApp({ connect: async () => catalogFake() });

    const res = await request(app).get('/api/entities').set(header);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.any(String) });
  });

  it('returns an entity detail', async () => {
    const app = createApp({ connect: async () => catalogFake() });
    await request(app).post('/api/connect').set(header).send(connection);

    const res = await request(app).get('/api/entities/Customer').set(header);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      attributes: [
        {
          name: 'Name',
          column: 'name',
          type: 3,
          length: 200,
          autoNumber: false,
          sqlType: 'character varying',
        },
      ],
      associations: [],
      shortId: '95',
      objectSequence: '3',
    });
  });

  it('returns 404 for an unknown entity', async () => {
    const app = createApp({ connect: async () => catalogFake() });
    await request(app).post('/api/connect').set(header).send(connection);

    const res = await request(app).get('/api/entities/Unknown').set(header);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: expect.any(String) });
  });

  it('returns 502 when the database refuses the connection', async () => {
    const app = createApp({
      connect: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:5432 (user mx, password secret)');
      },
    });

    const res = await request(app).post('/api/connect').set(header).send(connection);

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: expect.any(String) });
    expect(res.body.error).not.toContain('secret');
  });

  it('keeps sessions separate', async () => {
    const app = createApp({ connect: async () => catalogFake() });
    await request(app).post('/api/connect').set(header).send(connection);

    const res = await request(app).get('/api/entities').set('x-session-id', 'session-2');

    expect(res.status).toBe(409);
  });

  it('reports whether the session still has an open database', async () => {
    const app = createApp({ connect: async () => catalogFake() });

    const before = await request(app).get('/api/session').set(header);
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ connected: false });

    await request(app).post('/api/connect').set(header).send(connection);
    const after = await request(app).get('/api/session').set(header);
    expect(after.body).toEqual({ connected: true, database: 'test' });

    const otherSession = await request(app).get('/api/session').set('x-session-id', 'session-2');
    expect(otherSession.body).toEqual({ connected: false });
  });

  it('lists System users lazily with search, limit and offset', async () => {
    const db = fakeMendixDb(
      new Map([
        [
          /FROM mendixsystem\$entity\b/,
          [{ entity_name: 'System.User', table_name: 'system$user', superentity_id: null }],
        ],
        [
          /FROM "system\$user"/,
          [
            { id: '18295873486195941', name: 'MxAdmin' },
            { id: '18295873486196000', name: 'demo' },
          ],
        ],
      ]),
    );
    const app = createApp({ connect: async () => db });
    await request(app).post('/api/connect').set(header).send(connection);

    const res = await request(app)
      .get('/api/system-users?search=admin&limit=1&offset=0')
      .set(header);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      users: [{ id: '18295873486195941', name: 'MxAdmin' }],
      hasMore: true,
    });
    const userQuery = db.queries.find((query) => query.sql.includes('FROM "system$user"'));
    expect(userQuery?.params).toEqual(['%admin%']);
    expect(userQuery?.sql).toContain('LIMIT 2 OFFSET 0');
  });

  it('closes the previous database when a session reconnects', async () => {
    const first = catalogFake();
    const second = catalogFake();
    const dbs = [first, second];
    let index = 0;
    const app = createApp({ connect: async () => dbs[index++] });

    await request(app).post('/api/connect').set(header).send(connection);
    const res = await request(app).post('/api/connect').set(header).send(connection);

    expect(res.status).toBe(200);
    expect(first.isClosed).toBe(true);
    expect(second.isClosed).toBe(false);
  });
});
