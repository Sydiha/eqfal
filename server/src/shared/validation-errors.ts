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
      if (typeof b['error'] === 'string' && typeof b['code'] !== 'string') return json({ ...b, code: VALIDATION_FAILED });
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
