import request from 'supertest';
import { createApp } from './app';
import { describe, it, expect } from 'vitest';

describe('health', () => {
  it('is up', async () => {
    const res = await request(createApp()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'UP' });
  });
});
