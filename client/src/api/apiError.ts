/**
 * Shared API error parsing. The server keeps its HTTP status and legacy
 * `error` string and adds an optional stable `code`; screens map codes to
 * AR/EN messages under `errors.*` and never show the raw backend text.
 */

/** `detail` is kept for diagnostics only; the UI never renders it. */
export interface ApiFinding { code: string; count?: number; detail?: unknown }

/** Every stable code introduced/normalized in Task 35D Phase 1 (each needs AR + EN). */
export const PHASE1_ERROR_CODES = [
  'FISCAL_YEAR_CLOSE_BLOCKED',
  'FISCAL_YEAR_OVERLAP',
  'FISCAL_YEAR_ALREADY_CLOSED',
  'FISCAL_YEAR_CLOSED_IMMUTABLE',
  'MONTHLY_CLOSE_POLICY_LOCKED',
  'FISCAL_YEAR_CLOSED',
  'ACCOUNTING_PERIOD_CLOSED',
  'NO_ACTIVE_COMPANY',
  'INVALID_CREDENTIALS',
  'DB_UNAVAILABLE',
  'INVALID_REQUEST_ORIGIN',
  'INVALID_LOGIN_REQUEST',
  'NETWORK_ERROR',
] as const;

/** Stable codes added in Task 35D Phase 2 (each needs AR + EN). */
export const PHASE2_ERROR_CODES = [
  'MONTHLY_CLOSE_BLOCKED',
  'MONTHLY_CLOSE_PERIOD_NOT_OPEN',
  'MONTHLY_CLOSE_PERIOD_NOT_CLOSED',
  'MONTHLY_CLOSE_PERIOD_OVERLAP',
  'MONTHLY_CLOSE_INVALID_PERIOD',
  'MONTHLY_CLOSE_FISCAL_YEAR_CLOSED',
  'MONTHLY_CLOSE_PERIOD_CHANGED',
  'DOCUMENT_STATE_CONFLICT',
  'DOCUMENT_COUNTERPARTY_INVALID',
  'DOCUMENT_APPROVAL_DATA_INCOMPLETE',
  'COMPANY_SLUG_CONFLICT',
  'COMPANY_LAST_ACTIVE_CONFLICT',
  'ACCESS_ROLE_CEILING',
  'ACCESS_FULL_ACCESS_IMMUTABLE',
  'ACCESS_TARGET_PRIVILEGE',
  'ACCESS_LAST_FULL_ACCESS',
  'ACCESS_LAST_SYSTEM_ADMIN',
  'ACCESS_SELF_LOCKOUT',
  'ACCESS_SYSTEM_ADMIN_REQUIRED',
  'ACCESS_TARGET_INACTIVE',
  'ACCESS_COMPANY_INACTIVE',
  'ACCESS_EXTERNAL_AUDITOR_ROLE_MANAGED',
] as const;

/** Stable codes added in Phase B4 (password management; each needs AR + EN). */
export const PASSWORD_ERROR_CODES = [
  'ACCESS_SELF_PASSWORD_RESET',
  'ACCESS_SELF_MFA_RESET',
  'ACCESS_PASSWORD_RESET_CROSS_COMPANY',
  'INVALID_CURRENT_PASSWORD',
  'INVALID_PASSWORD_REQUEST',
  'PASSWORD_TOO_SHORT',
  'PASSWORD_TOO_LONG',
  'PASSWORD_SAME_AS_CURRENT',
  'PASSWORD_CONTAINS_EMAIL',
  'PASSWORD_RATE_LIMITED',
  'PASSWORD_RESET_RATE_LIMITED',
  'PASSWORD_CHANGE_REQUIRED',
] as const;

/** Stable codes for stale-write protection on draft edits (G7; each needs AR + EN). */
export const REVISION_ERROR_CODES = [
  'DOCUMENT_VERSION_CONFLICT',
  'JOURNAL_VERSION_CONFLICT',
  'FIXED_ASSET_VERSION_CONFLICT',
  'REVISION_REQUIRED',
  'REVISION_INVALID',
  'DOCUMENT_CHANGE_REASON_REQUIRED',
  'DOCUMENT_FILE_REPLACE_NOT_ALLOWED',
  'DOCUMENT_FILE_UNCHANGED',
  'DOCUMENT_DUPLICATE_REASON_INVALID',
] as const;

export const FISCAL_YEAR_BLOCKER_CODES = [
  'monthly_period_missing', 'monthly_period_open', 'draft_journals', 'unposted_operational_sources',
  'trial_balance_unbalanced', 'unresolved_documents', 'unconfirmed_obligations',
  'unreconciled_bank_transactions', 'pending_periodic_adjustments', 'pending_depreciation',
  'draft_fixed_assets', 'vat_incomplete', 'opening_balances_incomplete', 'partner_ownership_overlap',
] as const;

export const FISCAL_YEAR_WARNING_CODES = [
  'open_receivable_balance', 'open_payable_balance', 'zakat_tax_workpaper_not_ready',
  'wht_review_not_ready', 'partner_ownership_unconfirmed', 'vat_boundary_review',
  'vat_profile_needs_review', 'annual_closing_package_not_approved', 'monthly_periods_left_open',
] as const;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: unknown;
  readonly blockers: ApiFinding[];
  readonly warnings: ApiFinding[];
  readonly fields: Record<string, unknown> | null;
  readonly network: boolean;
  /** Top-level `cutover_date` of a cut-over range refusal (409 EXTERNAL_PERIOD_REPORT_UNAVAILABLE / CASH_FLOW_EXTERNAL_PERIOD). */
  readonly cutoverDate: string | null;

  constructor(init: {
    status: number;
    code?: string | null;
    message?: string;
    details?: unknown;
    blockers?: ApiFinding[];
    warnings?: ApiFinding[];
    fields?: Record<string, unknown> | null;
    network?: boolean;
    cutoverDate?: string | null;
  }) {
    super(init.message ?? `API request failed (${init.status})`);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code ?? (init.network ? 'NETWORK_ERROR' : null);
    this.details = init.details;
    this.blockers = init.blockers ?? [];
    this.warnings = init.warnings ?? [];
    this.fields = init.fields ?? null;
    this.network = init.network ?? false;
    this.cutoverDate = init.cutoverDate ?? null;
  }
}

const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function findings(value: unknown): ApiFinding[] {
  if (!Array.isArray(value)) return [];
  const out: ApiFinding[] = [];
  for (const item of value) {
    const entry = asObject(item);
    if (entry && typeof entry.code === 'string') {
      const finding: ApiFinding = { code: entry.code };
      if (typeof entry.count === 'number') finding.count = entry.count;
      if (entry.detail !== undefined) finding.detail = entry.detail;
      out.push(finding);
    }
  }
  return out;
}

/** Build an ApiError from a non-OK response. Never throws; non-JSON bodies yield a status-only error. */
export async function parseApiError(response: Response): Promise<ApiError> {
  let payload: Record<string, unknown> | null = null;
  try {
    payload = asObject(await response.clone().json());
  } catch {
    payload = null; // proxy HTML, empty body, truncated JSON
  }
  return new ApiError({
    status: response.status,
    code: payload && typeof payload.code === 'string' ? payload.code : null,
    message: payload && typeof payload.error === 'string' ? payload.error : undefined,
    details: payload?.details,
    blockers: findings(payload?.blockers),
    warnings: findings(payload?.warnings),
    fields: asObject(payload?.fields),
    cutoverDate: payload && typeof payload.cutover_date === 'string' ? payload.cutover_date : null,
  });
}

/** Normalize anything thrown by fetch/parse into an ApiError (aborts are rethrown unchanged). */
export function toApiError(reason: unknown): ApiError {
  if (reason instanceof ApiError) return reason;
  return new ApiError({ status: 0, network: true, message: reason instanceof Error ? reason.message : undefined });
}

export const isAbortError = (reason: unknown): boolean => reason instanceof DOMException && reason.name === 'AbortError';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Translated message for a known code, or null so the caller can keep its own
 * generic fallback. 503 without a code is treated as DB_UNAVAILABLE.
 */
export function apiErrorMessage(error: ApiError, t: Translate): string | null {
  const code = error.network ? 'NETWORK_ERROR' : error.code ?? (error.status === 503 ? 'DB_UNAVAILABLE' : null);
  if (!code) return null;
  const key = `errors.${code}`;
  const text = t(key);
  if (text !== key) return text;
  // Refusals of the asset and first-classification rules keep their texts together in one namespace.
  const assetKey = `assetAccounting.errors.${code}`, assetText = t(assetKey);
  return assetText === assetKey ? null : assetText;
}

export function findingMessage(kind: 'blockers' | 'warnings', finding: ApiFinding, t: Translate): string {
  const key = `errors.${kind}.${finding.code}`;
  const text = t(key, { count: finding.count ?? 0 });
  return text === key ? t(`errors.${kind}.unknown`, { count: finding.count ?? 0 }) : text;
}

/**
 * Message for any failure a screen catches: a localized message for a known code (or network /
 * 403 / 503), otherwise the screen's localized `fallback`. Raw backend text is never returned.
 * A 401 returns '' because the session handler already redirects.
 */
export function screenErrorMessage(reason: unknown, t: Translate, fallback: string): string {
  const error = toApiError(reason);
  if (error.status === 401) return '';
  const known = apiErrorMessage(error, t);
  if (known) return known;
  if (error.status === 403) return t('errors.FORBIDDEN');
  return fallback;
}

/** Localized message only when the failure is a real API refusal with a known code; '' otherwise so the caller keeps its own fallback. */
export function codedErrorMessage(reason: unknown, t: Translate): string {
  if (!(reason instanceof ApiError) || reason.network) return '';
  return screenErrorMessage(reason, t, '');
}
