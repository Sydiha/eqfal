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
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_SHAPE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/** Start/end key pairs used by the API for a date range. */
const RANGE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['from', 'to'], ['start_date', 'end_date'], ['date_from', 'date_to'], ['from_date', 'to_date'],
  ['period_start', 'period_end'], ['start', 'end'], ['issue_from', 'issue_to'], ['due_from', 'due_to'],
  ['transaction_from', 'transaction_to'], ['valid_from', 'valid_to'], ['effective_from', 'effective_to'],
];
const DATE_KEY = /(^|_)(date|from|to|start|end|since|until)$|^as_of(_date)?$/;
const AMOUNT_KEY = /(^|_)(amount|total|price|quantity|balance|cost|salary|rate)$/;

const flat = (source: unknown): Record<string, unknown> =>
  typeof source === 'object' && source !== null && !Array.isArray(source) ? (source as Record<string, unknown>) : {};

/** Inspect the request that was just rejected and name what is wrong with it. Pure; no I/O. */
export function diagnoseRequest(query: unknown, body: unknown): { code: string; fields: FieldIssues } {
  const merged: Record<string, unknown> = { ...flat(query), ...flat(body) };
  const fields: FieldIssues = {};
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value !== 'string' || value === '') continue;
    if (DATE_KEY.test(key) && !isCalendarDate(value.slice(0, 10))) fields[key] = INVALID_DATE;
  }
  for (const [key, value] of Object.entries(merged)) {
    if (/(^|_)id$/.test(key) && typeof value === 'string' && value !== '' && !UUID_SHAPE.test(value)) fields[key] = INVALID_IDENTIFIER;
  }
  for (const [key, value] of Object.entries(merged)) {
    if (!AMOUNT_KEY.test(key) || value === '' || value === null || value === undefined) continue;
    if ((typeof value === 'string' || typeof value === 'number') && !Number.isFinite(Number(value))) fields[key] = INVALID_AMOUNT;
  }
  for (const [a, b] of RANGE_PAIRS) {
    const from = merged[a], to = merged[b];
    if (isCalendarDate(from) && isCalendarDate(to) && to < from) { fields[a] = DATE_RANGE_INVALID; fields[b] = DATE_RANGE_INVALID; }
  }
  const issues = Object.values(fields);
  const code = issues.includes(DATE_RANGE_INVALID) ? DATE_RANGE_INVALID
    : issues.includes(INVALID_DATE) ? INVALID_DATE
    : issues.includes(INVALID_AMOUNT) ? INVALID_AMOUNT : issues.includes(INVALID_IDENTIFIER) ? INVALID_IDENTIFIER : VALIDATION_FAILED;
  return { code, fields };
}

/**
 * Express middleware: any 400 JSON body that has an `error` string but no `code` gets a stable
 * code plus the offending fields. Responses that already carry a code are never modified, so the
 * many module-specific codes keep working unchanged.
 */
export function validationErrorCodes(req: Request, res: Response, next: NextFunction): void {
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.statusCode === 400 && body && typeof body === 'object' && !Array.isArray(body)) {
      const b = body as Record<string, unknown>;
      if (typeof b['error'] === 'string' && typeof b['code'] !== 'string') {
        let { code, fields } = diagnoseRequest(req.query, req.body);
        // The statement services refuse a range outside the fiscal year without saying which end; name the date fields that were supplied.
        if (code === VALIDATION_FAILED && b['error'] === 'Invalid report date range') {
          const q = flat(req.query);
          for (const k of ['start_date', 'end_date']) if (typeof q[k] === 'string') fields[k] = REPORT_DATE_OUT_OF_YEAR;
          code = REPORT_DATE_OUT_OF_YEAR;
        }
        return json({ ...b, code, ...(Object.keys(fields).length && b['fields'] === undefined ? { fields } : {}) });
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
