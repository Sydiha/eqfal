import { ApiError, toApiError } from '../api/apiError';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Field name -> localized message to show beside that field. */
export type FieldErrors = Record<string, string>;

export interface FieldErrorResult {
  /** Message for each field that should show text. A range error shows once, on the end field. */
  messages: FieldErrors;
  /** Every field to mark `aria-invalid` (includes the start field of a range, which shows no text). */
  invalid: string[];
}

const END_FIELD = /(^|_)(to|end|until)(_date)?$/;
const text = (t: Translate, ...keys: string[]): string | null => {
  for (const key of keys) { const v = t(key); if (v !== key) return v; }
  return null;
};

/**
 * Localized per-field messages from a server refusal (`fields: { name: ISSUE }`). Returns null when the
 * error names no field, so the caller falls back to its screen-level message. The server's English text is never used.
 */
export function apiFieldErrors(reason: unknown, t: Translate): FieldErrorResult | null {
  const error = toApiError(reason);
  const fields = error.fields;
  if (!(error instanceof ApiError) || !fields || Object.keys(fields).length === 0) return null;
  const entries = Object.entries(fields).filter((e): e is [string, string] => typeof e[1] === 'string');
  if (entries.length === 0) return null;
  const messages: FieldErrors = {};
  const invalid = entries.map(([name]) => name);
  const rangeNames = entries.filter(([, issue]) => issue === 'DATE_RANGE_INVALID').map(([name]) => name);
  const rangeHost = rangeNames.find((name) => END_FIELD.test(name)) ?? rangeNames[rangeNames.length - 1];
  for (const [name, issue] of entries) {
    if (issue === 'DATE_RANGE_INVALID' && name !== rangeHost) continue;
    messages[name] = text(t, `errors.fieldIssues.${issue}`, `errors.${issue}`) ?? t('errors.VALIDATION_FAILED');
  }
  return { messages, invalid };
}

/** Client-side date range check, same wording as the server's DATE_RANGE_INVALID / REPORT_DATE_OUT_OF_YEAR. */
export function dateRangeErrors(
  range: { from: string; to: string; fromName: string; toName: string },
  t: Translate,
  year?: { start: string; end: string },
): FieldErrors {
  const out: FieldErrors = {};
  const { from, to, fromName, toName } = range;
  // The start field is marked invalid without repeating the text; the message sits once, on the end field.
  if (from && to && to < from) { out[fromName] = ''; out[toName] = t('errors.DATE_RANGE_INVALID'); return out; }
  if (year && from && (from < year.start || from > year.end)) out[fromName] = t('errors.REPORT_DATE_OUT_OF_YEAR');
  if (year && to && (to > year.end || to < year.start)) out[toName] = t('errors.REPORT_DATE_OUT_OF_YEAR');
  return out;
}

/** Moves focus to the first control marked invalid, after the DOM has updated. */
export function focusFirstInvalid(root: HTMLElement | null) {
  window.setTimeout(() => root?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0);
}

/**
 * Client-side check of a "create a period" form (fiscal year + start + end) with the same wording as the server's REQUIRED /
 * INVALID_DATE / DATE_RANGE_INVALID refusals, so the user is told before sending. Names match the API fields.
 */
export function periodFormErrors(v: { fiscal_year_id: string; period_start: string; period_end: string }, t: Translate): FieldErrors {
  const out: FieldErrors = {};
  if (!v.fiscal_year_id) out['fiscal_year_id'] = t('errors.fieldIssues.FISCAL_YEAR_REQUIRED');
  if (!v.period_start) out['period_start'] = t('errors.fieldIssues.REQUIRED');
  if (!v.period_end) out['period_end'] = t('errors.fieldIssues.REQUIRED');
  if (Object.keys(out).length) return out;
  return dateRangeErrors({ from: v.period_start, to: v.period_end, fromName: 'period_start', toName: 'period_end' }, t);
}
