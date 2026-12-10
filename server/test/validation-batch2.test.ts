import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { badIdentifierParams, periodBodyIssues, validationErrorCodes } from '../src/shared/validation-errors';
import { LOG_REDACT_PATHS, safeErrorSerializer } from '../src/shared/logger';

describe('period request issues (VAT and monthly close)', () => {
  const FY = '6f1d2c3b-1111-4a2b-8c3d-123456789abc';
  it('accepts a valid body', () => expect(periodBodyIssues({ fiscal_year_id: FY, period_start: '2026-01-01', period_end: '2026-01-31' })).toBeNull());
  it('names every missing field', () => expect(periodBodyIssues({})?.fields).toEqual({ fiscal_year_id: 'REQUIRED', period_start: 'REQUIRED', period_end: 'REQUIRED' }));
  it('names invalid identifiers and impossible dates separately', () => {
    expect(periodBodyIssues({ fiscal_year_id: 'abc', period_start: '2026-02-30', period_end: '2026-03-01' })?.fields).toEqual({ fiscal_year_id: 'INVALID_IDENTIFIER', period_start: 'INVALID_DATE' });
  });
  it('reports a reversed range on both fields with the range code', () => {
    const issue = periodBodyIssues({ fiscal_year_id: FY, period_start: '2026-02-01', period_end: '2026-01-31' });
    expect(issue).toMatchObject({ code: 'DATE_RANGE_INVALID', fields: { period_start: 'DATE_RANGE_INVALID', period_end: 'DATE_RANGE_INVALID' } });
  });
  it('does not attribute unsupported keys to a field', () => {
    expect(periodBodyIssues({ fiscal_year_id: FY, period_start: '2026-01-01', period_end: '2026-01-31', extra: 1 })).toMatchObject({ code: 'INVALID_REQUEST_BODY', fields: {} });
  });
});

describe('malformed path identifiers', () => {
  const app = express();
  app.use(validationErrorCodes);
  const generic = (_q: express.Request, s: express.Response) => { s.status(400).json({ error: 'Invalid request' }); };
  app.get('/vat-periods/:id', generic);
  app.get('/things/:id', generic); // same parameter name, no verified UUID contract
  app.get('/things/:id/parts/:partId', generic);
  app.get('/keys/:key', generic);
  app.get('/years/:fiscalYearId', generic);
  app.get('/own/:id', (_q, s) => { s.status(400).json({ error: 'Bad', code: 'OWN_CODE', fields: { id: 'OWN' } }); });
  const ID = '6f1d2c3b-1111-4a2b-8c3d-123456789abc';
  it('names a non-UUID id only on a route verified to require a UUID', async () => {
    expect((await request(app).get('/vat-periods/not-a-uuid')).body).toEqual({ error: 'Invalid request', code: 'INVALID_IDENTIFIER', fields: { id: 'INVALID_IDENTIFIER' } });
  });
  it('stays generic for unverified routes even when the parameter is named id or *Id', async () => {
    for (const path of ['/things/not-a-uuid', `/things/${ID}/parts/zzz`, '/keys/abc', '/years/2026', '/years/not-a-uuid'])
      expect([path, (await request(app).get(path)).body]).toEqual([path, { error: 'Invalid request', code: 'VALIDATION_FAILED' }]);
  });
  it('stays generic when the verified identifier is valid', async () => {
    expect((await request(app).get(`/vat-periods/${ID}`)).body).toEqual({ error: 'Invalid request', code: 'VALIDATION_FAILED' });
  });
  it('never overrides an explicit module code', async () => {
    expect((await request(app).get('/own/not-a-uuid')).body).toEqual({ error: 'Bad', code: 'OWN_CODE', fields: { id: 'OWN' } });
  });
  it('badIdentifierParams yields nothing for unlisted routes', () => {
    expect(badIdentifierParams({ id: 'x' }, '/things/:id')).toEqual({});
    expect(badIdentifierParams({ id: 'x' })).toEqual({});
  });
});

describe('request and error logging (AUD-10)', () => {
  it('drops database detail, SQL and bound values from logged errors but keeps the message and stack', () => {
    const err = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
      detail: 'Key (email)=(person@example.test) already exists.', where: 'SQL statement "INSERT ..."', parameters: ['person@example.test'], query: 'INSERT INTO users', hint: 'h', code: '23505', constraint: 'users_email_key',
    });
    const out = safeErrorSerializer(err);
    expect(JSON.stringify(out)).not.toContain('person@example.test');
    for (const field of ['detail', 'where', 'parameters', 'query', 'hint']) expect(out).not.toHaveProperty(field);
    expect(out['message']).toContain('duplicate key');
    expect(out['code']).toBe('23505');
    expect(typeof out['stack']).toBe('string');
  });
  it('redacts credentials and cookies wherever they are logged', () => {
    for (const path of ['password', '*.password', 'token', '*.token', 'req.headers.cookie', 'req.headers.authorization']) expect(LOG_REDACT_PATHS).toContain(path);
  });
});
