import { existsSync, readFileSync } from 'node:fs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { fakeMendixDb, type FakeMendixDb, type SqlPattern } from '../db/fakeMendixDb';
import type { Exec } from './stagingRoutes';

const staging = {
  dialect: 'sqlserver',
  host: 'localhost',
  port: 1433,
  database: 'insertmendix_staging',
  user: 'sa',
  password: 'secret',
};

const scriptBody = {
  staging,
  entity: 'MyModule.Customer',
  mendixEntity: 'MyModule.Customer',
  projectPath: 'D:\\apps\\app.mpr',
};

/** A staging database fake: DDL and inserts accepted, two staged columns. */
function stagingFake(): FakeMendixDb {
  return fakeMendixDb(
    new Map<SqlPattern, unknown[]>([
      [/^DROP TABLE|^IF OBJECT_ID/, []],
      [/^CREATE TABLE/, []],
      [/^INSERT INTO/, []],
      [/FROM information_schema\.columns/, [{ column_name: 'Name' }, { column_name: 'Age' }]],
    ]),
    'sqlserver',
  );
}

describe('staging API', () => {
  it('stages the rows and returns the table and count', async () => {
    const db = stagingFake();
    const app = createApp({ connect: async () => db });

    const res = await request(app)
      .post('/api/stage')
      .send({ staging, entity: 'MyModule.Customer', rows: [{ Name: 'Ann' }] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ table: 'staging_MyModule_Customer', rows: 1 });
    // The staging connection is request-scoped: it is closed before the reply.
    expect(db.isClosed).toBe(true);
  });

  it('rejects a bad staging connection with 400 and never connects', async () => {
    let connects = 0;
    const app = createApp({
      connect: async () => {
        connects += 1;
        return stagingFake();
      },
    });

    const res = await request(app)
      .post('/api/stage')
      .send({ staging: { ...staging, port: 'nope' }, entity: 'E', rows: [{ A: '1' }] });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.any(String) });
    expect(connects).toBe(0);
  });

  it('rejects rows that are not string-valued objects', async () => {
    const app = createApp({ connect: async () => stagingFake() });

    const res = await request(app)
      .post('/api/stage')
      .send({ staging, entity: 'E', rows: [{ A: 1 }] });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.any(String) });
  });

  it('returns 502 without leaking credentials when the staging database fails', async () => {
    const app = createApp({
      connect: async () => {
        throw new Error('Login failed for sa, password secret');
      },
    });

    const res = await request(app)
      .post('/api/stage')
      .send({ staging, entity: 'E', rows: [{ A: '1' }] });

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: expect.any(String) });
    expect(res.body.error).not.toContain('secret');
  });

  it('builds the import script from the staged columns', async () => {
    const db = stagingFake();
    const app = createApp({ connect: async () => db });

    const res = await request(app).post('/api/mxcli/script').send(scriptBody);

    expect(res.status).toBe(200);
    expect(res.body.mdl).toContain(
      "sql connect sqlserver 'sqlserver://sa:secret@localhost:1433?database=insertmendix_staging' as source;",
    );
    expect(res.body.mdl).toContain(
      'query \'SELECT [Name], [Age] FROM [staging_MyModule_Customer]\' into "MyModule"."Customer"',
    );
    expect(res.body.mdl).toContain('map ("Name" as "Name", "Age" as "Age")');
    expect(db.isClosed).toBe(true);
  });

  it('returns 404 when nothing is staged yet', async () => {
    const db = fakeMendixDb(
      new Map<SqlPattern, unknown[]>([[/FROM information_schema\.columns/, []]]),
      'sqlserver',
    );
    const app = createApp({ connect: async () => db });

    const res = await request(app).post('/api/mxcli/script').send(scriptBody);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: expect.any(String) });
  });

  it('rejects a script request without a project path', async () => {
    const app = createApp({ connect: async () => stagingFake() });
    const { projectPath: _projectPath, ...withoutProject } = scriptBody;

    const res = await request(app).post('/api/mxcli/script').send(withoutProject);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: expect.stringMatching(/projectPath/) });
  });

  it('runs mxcli on the generated MDL in a temporary file', async () => {
    const calls: { command: string; args: string[]; mdl: string }[] = [];
    const exec: Exec = async (command, args) => {
      // Read the script while it still exists; the route deletes it after.
      calls.push({ command, args, mdl: readFileSync(args[1]!, 'utf8') });
      return { exitCode: 0, output: 'Imported 2 rows' };
    };
    const app = createApp({ connect: async () => stagingFake(), exec });

    const res = await request(app).post('/api/mxcli/run').send(scriptBody);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ exitCode: 0, output: 'Imported 2 rows' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe('mxcli');
    expect(calls[0]?.args.slice(0, 2)).toEqual(['exec', expect.stringMatching(/\.mdl$/)]);
    expect(calls[0]?.args.slice(2)).toEqual(['-p', scriptBody.projectPath]);
    expect(calls[0]?.mdl).toContain('import from source');
    expect(existsSync(calls[0]!.args[1]!)).toBe(false);
  });

  it('returns the exit code and output of a failed run', async () => {
    const exec: Exec = async () => ({ exitCode: 1, output: 'MDL error: unknown entity' });
    const app = createApp({ connect: async () => stagingFake(), exec });

    const res = await request(app).post('/api/mxcli/run').send(scriptBody);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ exitCode: 1, output: 'MDL error: unknown entity' });
  });

  it('returns 502 when mxcli cannot start', async () => {
    const exec: Exec = async () => {
      throw new Error('spawn mxcli ENOENT');
    };
    const app = createApp({ connect: async () => stagingFake(), exec });

    const res = await request(app).post('/api/mxcli/run').send(scriptBody);

    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: expect.any(String) });
  });
});
