import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { compressLargeJson } from '../src/shared/compress-json';

describe('compression of large JSON answers', () => {
  const app = express();
  const rows = Array.from({ length: 2000 }, (_, i) => ({ id: i, name: 'مورد' }));
  app.use(compressLargeJson);
  app.get('/large', (_req, res) => { res.status(201).json({ rows }); });
  app.get('/small', (_req, res) => { res.json({ ok: true }); });
  app.get('/file', (_req, res) => { res.type('application/pdf').send(Buffer.alloc(100_000)); });
  app.get('/text', (_req, res) => { res.type('text/plain').send('x'.repeat(100_000)); });

  it('sends a large list as gzip, with the same content and status', async () => {
    const r = await request(app).get('/large').set('Accept-Encoding', 'gzip');
    expect(r.status).toBe(201);
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.headers['vary']).toContain('Accept-Encoding');
    expect(Number(r.headers['content-length'])).toBeLessThan(JSON.stringify({ rows }).length / 4);
    expect(r.body).toEqual({ rows });
  });
  it('leaves a client without gzip, small answers, files and text unchanged', async () => {
    const plain = await request(app).get('/large').set('Accept-Encoding', 'identity');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body).toEqual({ rows });
    for (const url of ['/small', '/file', '/text']) expect((await request(app).get(url).set('Accept-Encoding', 'gzip')).headers['content-encoding'], url).toBeUndefined();
  });
});
