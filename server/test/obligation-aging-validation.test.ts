import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ pool: { query: async () => ({ rows: [] }) } as any }));
vi.mock('../src/db/pool', () => ({ get default() { return mocks.pool; } }));
vi.mock('../src/modules/auth/auth.middleware', () => ({
  getAuthenticatedContext: () => ({ activeCompanyId: '11111111-1111-4111-8111-111111111111', capabilities: ['obligation.view'], user: { id: 'u' } }),
  requireAuth: (_q: Request, _s: Response, next: NextFunction) => next(),
  requireActiveCompany: (_q: Request, _s: Response, next: NextFunction) => next(),
  requireCapability: () => (_q: Request, _s: Response, next: NextFunction) => next(),
}));
const { obligationAgingRouter } = await import('../src/modules/obligations/obligation-aging');
const app = express();
app.use('/api', obligationAgingRouter);

describe('aging report as-of date validation (AUD-03)', () => {
  it.each(['2026-02-30', 'tomorrow', '2026-1-1', ''])('names as_of_date for %j', async (value) => {
    const response = await request(app).get('/api/obligations/aging').query({ as_of_date: value });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'INVALID_DATE', fields: { as_of_date: 'INVALID_DATE' } });
  });
  it('rejects a repeated parameter on the same field', async () => {
    const response = await request(app).get('/api/obligations/aging?as_of_date=2026-01-01&as_of_date=2026-01-02');
    expect(response.body.fields).toEqual({ as_of_date: 'INVALID_DATE' });
  });
});
