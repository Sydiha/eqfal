import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { reportRangeIssue, validationErrorCodes } from '../src/shared/validation-errors';

const app = express();
app.use(express.json());
app.use(validationErrorCodes);
app.get('/generic', (_req, res) => { res.status(400).json({ error: 'Invalid request' }); });
app.post('/generic', (_req, res) => { res.status(400).json({ error: 'Invalid request' }); });
app.get('/coded', (_req, res) => { res.status(400).json({ error: 'x', code: 'MODULE_SPECIFIC' }); });
app.get('/statement', (_req, res) => { res.status(400).json({ error: 'Invalid report date range' }); });
app.get('/explicit', (_req, res) => { res.status(400).json({ error: 'x', code: 'DATE_RANGE_INVALID', fields: { from: 'DATE_RANGE_INVALID', to: 'DATE_RANGE_INVALID' } }); });
app.get('/conflict', (_req, res) => { res.status(409).json({ error: 'Conflict' }); });

describe('system-wide validation error contract (AUD-03)', () => {
  it('adds a stable VALIDATION_FAILED code to a generic 400 and never changes the status or legacy text', async () => {
    const res = await request(app).get('/generic');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid request', code: 'VALIDATION_FAILED' });
  });
  it('does not infer a field from a reversed range, a bad date, an amount or an identifier (ambiguous requests)', async () => {
    for (const url of ['/generic?period_start=2026-05-01&period_end=2026-02-01', '/generic?counterparty_id=not-a-uuid', '/generic?from=2026-02-30&to=2026-01-01']) {
      const res = await request(app).get(url);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid request', code: 'VALIDATION_FAILED' });
    }
    const body = await request(app).post('/generic').send({ transaction_date: '2026-02-30', amount: 'abc', note: 'fine' });
    expect(body.body).toEqual({ error: 'Invalid request', code: 'VALIDATION_FAILED' });
  });
  it('keeps explicit module codes and field metadata untouched', async () => {
    const res = await request(app).get('/explicit');
    expect(res.body).toEqual({ error: 'x', code: 'DATE_RANGE_INVALID', fields: { from: 'DATE_RANGE_INVALID', to: 'DATE_RANGE_INVALID' } });
  });
  it('does not touch a response that already has a module-specific code, nor non-400 responses', async () => {
    expect((await request(app).get('/coded')).body).toEqual({ error: 'x', code: 'MODULE_SPECIFIC' });
    expect((await request(app).get('/conflict')).body).toEqual({ error: 'Conflict' });
  });
  it('does not guess a cause for the generic statement range refusal', async () => {
    const res = await request(app).get('/statement?start_date=2025-12-01&end_date=2026-02-01');
    expect(res.body).toEqual({ error: 'Invalid report date range', code: 'VALIDATION_FAILED' });
  });
  it('never echoes request values in the response', async () => {
    const res = await request(app).get('/generic?from=secret-value&to=2026-01-01');
    expect(JSON.stringify(res.body)).not.toContain('secret-value');
  });
});

describe('reportRangeIssue (AUD-01)', () => {
  const y: [string, string] = ['2026-01-01', '2026-12-31'];
  it('accepts a range inside the year', () => expect(reportRangeIssue('2026-02-01', '2026-03-01', ...y)).toBeNull());
  it('reports a reversed range on both fields', () => expect(reportRangeIssue('2026-03-01', '2026-02-01', ...y)).toMatchObject({ code: 'DATE_RANGE_INVALID', fields: { start_date: 'DATE_RANGE_INVALID', end_date: 'DATE_RANGE_INVALID' } }));
  it('reports only the end that leaves the year', () => expect(reportRangeIssue('2026-02-01', '2027-01-05', ...y)).toMatchObject({ code: 'REPORT_DATE_OUT_OF_YEAR', fields: { end_date: 'REPORT_DATE_OUT_OF_YEAR' } }));
  it('reports a malformed date by field', () => expect(reportRangeIssue('2026-02-31', '2026-03-01', ...y)).toMatchObject({ code: 'INVALID_DATE', fields: { start_date: 'INVALID_DATE' } }));
});
