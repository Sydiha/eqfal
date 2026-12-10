import type { NextFunction, Request, Response } from 'express';

/**
 * System-wide validation error contract (AUD-01..04).
 *
 * Every 400 the API returns carries a stable `code` and, when it can be determined, a `fields`
 * object mapping each offending request field to a stable issue code. The legacy English `error`
 * string is kept for API compatibility but the client never renders it: it maps `code` / `fields`
 * to localized AR/EN text. Nothing here ever echoes an exception, SQL text or a stack.
 */
export const VALIDATION_FAILED = 'VALIDATION_FAILED';
export const DATE_RANGE_INVALID = 'DATE_RANGE_INVALID';
export const INVALID_DATE = 'INVALID_DATE';
export const INVALID_AMOUNT = 'INVALID_AMOUNT';
export const REPORT_DATE_OUT_OF_YEAR = 'REPORT_DATE_OUT_OF_YEAR';
export const REPORT_DATE_INVALID = 'REPORT_DATE_INVALID';

export type FieldIssues = Record<string, string>;

export const INVALID_IDENTIFIER = 'INVALID_IDENTIFIER';
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_SHAPE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/**
 * Express middleware: any 400 JSON body that has an `error` string but no `code` gets the stable generic
 * code VALIDATION_FAILED and nothing else. It deliberately never inspects the request to guess a field or a
 * cause: a rejection is attributed to a field only by the code that actually performed that check, which
 * returns its own `code` / `fields` (those responses are never modified here).
 */
export function validationErrorCodes(_req: Request, res: Response, next: NextFunction): void {
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.statusCode === 400 && body && typeof body === 'object' && !Array.isArray(body)) {
      const b = body as Record<string, unknown>;
      if (typeof b['error'] === 'string' && typeof b['code'] !== 'string') {
        // A malformed path identifier is a fact about the URL, not a guess: name it. Anything else stays generic.
        const bad = badIdentifierParams((_req.params ?? {}) as Record<string, string | undefined>, typeof _req.route?.path === 'string' ? _req.route.path : '');
        if (Object.keys(bad).length) return json({ ...b, code: INVALID_IDENTIFIER, fields: bad });
        return json({ ...b, code: VALIDATION_FAILED });
      }
    }
    return json(body);
  }) as Response['json'];
  next();
}

/** Body for an explicit validation refusal: stable code, offending field(s), legacy English message. */
export const validationBody = (code: string, fields: FieldIssues, message: string) =>
  ({ error: message, code, ...(Object.keys(fields).length ? { fields } : {}) });

/** A report date range that cannot be served, with the exact field(s) to correct. Null when the range is valid. */
export function reportRangeIssue(from: string, to: string, yearStart: string, yearEnd: string, keys: { from: string; to: string } = { from: 'start_date', to: 'end_date' }): { code: string; fields: FieldIssues; message: string } | null {
  const fields: FieldIssues = {};
  if (!isCalendarDate(from)) fields[keys.from] = INVALID_DATE;
  if (!isCalendarDate(to)) fields[keys.to] = INVALID_DATE;
  if (Object.keys(fields).length) return { code: INVALID_DATE, fields, message: 'Invalid report date' };
  if (to < from) return { code: DATE_RANGE_INVALID, fields: { [keys.from]: DATE_RANGE_INVALID, [keys.to]: DATE_RANGE_INVALID }, message: 'The end date must not precede the start date' };
  if (from < yearStart) fields[keys.from] = REPORT_DATE_OUT_OF_YEAR;
  if (to > yearEnd) fields[keys.to] = REPORT_DATE_OUT_OF_YEAR;
  if (Object.keys(fields).length) return { code: REPORT_DATE_OUT_OF_YEAR, fields, message: 'The report dates must fall inside the selected fiscal year' };
  return null;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuidShape = (value: unknown): value is string => typeof value === 'string' && UUID_SHAPE.test(value);

/**
 * Exact reason a "create a period" body (fiscal_year_id, period_start, period_end) was refused, by field. Used by the VAT and
 * monthly-close create routes. Only checks the same conditions their parsers enforce; null means the shape is valid.
 */
export function periodBodyIssues(body: unknown): { code: string; fields: FieldIssues; message: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: INVALID_REQUEST_BODY, fields: {}, message: 'The request body must be a JSON object' };
  const x = body as Record<string, unknown>;
  const fields: FieldIssues = {};
  if (x['fiscal_year_id'] === undefined || x['fiscal_year_id'] === null || x['fiscal_year_id'] === '') fields['fiscal_year_id'] = 'REQUIRED';
  else if (!isUuidShape(x['fiscal_year_id'])) fields['fiscal_year_id'] = INVALID_IDENTIFIER;
  for (const name of ['period_start', 'period_end']) {
    if (x[name] === undefined || x[name] === null || x[name] === '') fields[name] = 'REQUIRED';
    else if (!isCalendarDate(x[name])) fields[name] = INVALID_DATE;
  }
  if (Object.keys(fields).length) return { code: VALIDATION_FAILED, fields, message: 'Invalid period request' };
  if ((x['period_end'] as string) < (x['period_start'] as string)) return { code: DATE_RANGE_INVALID, fields: { period_start: DATE_RANGE_INVALID, period_end: DATE_RANGE_INVALID }, message: 'The end date must not precede the start date' };
  const unknown = Object.keys(x).filter((k) => !['fiscal_year_id', 'period_start', 'period_end'].includes(k));
  if (unknown.length) return { code: INVALID_REQUEST_BODY, fields: {}, message: 'The request contains unsupported fields' };
  return null;
}
export const INVALID_REQUEST_BODY = 'INVALID_REQUEST_BODY';

/**
 * Route patterns whose handler is verified to reject a non-UUID path identifier (each performs a UUID test on the named
 * parameter before anything else). A parameter name alone proves nothing: other routes may take codes, keys or slugs, so
 * every other route keeps the generic code. Add a pattern here only after checking its handler.
 */
export const VERIFIED_UUID_ROUTE_PARAMS: Readonly<Record<string, readonly string[]>> = {
  '/vat-periods/:id': ['id'],
  '/vat-periods/:id/close': ['id'],
  '/vat-periods/:id/reopen': ['id'],
  '/vat-adjustments/:id/review': ['id'],
  '/vat-adjustments/:id/apply': ['id'],
  '/employee-salary-advances/:id/approve': ['id'],
  '/employee-salary-advances/:id/cancel-pending': ['id'],
  '/employee-salary-advances/:id/issue': ['id'],
};

/** Names the verified UUID path parameters of this route that are not UUIDs. Unlisted routes yield nothing. */
export function badIdentifierParams(params: Record<string, string | undefined>, routePath = ''): FieldIssues {
  const out: FieldIssues = {};
  for (const name of VERIFIED_UUID_ROUTE_PARAMS[routePath] ?? []) { const v = params[name]; if (typeof v === 'string' && !isUuidShape(v)) out[name] = INVALID_IDENTIFIER; }
  return out;
}
