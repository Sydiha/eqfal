/**
 * Server-side paging of a list endpoint (G-23). Paging is opt-in: without `page` an endpoint answers exactly as before, so existing readers keep working.
 * A page past the end answers the last page. `include` names one record that the screen is showing: it comes back with any page while it still matches the filters.
 */
export const LIST_PAGE_MAX = 200;
const SEARCH_MAX = 200;
export class ListQueryError extends Error {}
export type ListPage = { page: number; size: number; include: string | null };
export type ListQuery = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^-?\d{1,16}(\.\d{1,2})?$/;

const text = (query: ListQuery, name: string): string | null => {
  const value = query[name];
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new ListQueryError(`${name} must be a single value`);
  return value;
};
const matching = (query: ListQuery, name: string, pattern: RegExp, what: string) => {
  const value = text(query, name);
  if (value !== null && !pattern.test(value)) throw new ListQueryError(`${name} must be ${what}`);
  return value;
};
const integer = (query: ListQuery, name: string, fallback: number, max: number) => {
  const value = Number(matching(query, name, /^\d{1,7}$/, 'a whole number') ?? fallback);
  if (value < 1 || value > max) throw new ListQueryError(`${name} must be from 1 to ${max}`);
  return value;
};

/** Null when the caller did not ask for a page. */
export function parseListPage(query: ListQuery): ListPage | null {
  if (query['page'] === undefined) return null;
  return { page: integer(query, 'page', 1, 9_999_999), size: integer(query, 'page_size', 50, LIST_PAGE_MAX), include: listUuid(query, 'include') };
}
export const listUuid = (query: ListQuery, name: string) => matching(query, name, UUID, 'a record id');
/** A link may carry the id of a party that no longer exists or was mistyped; the screen then shows the unfiltered list, so anything that is not an id counts as no filter. */
export const listUuidOrNone = (query: ListQuery, name: string) => { const value = query[name]; return typeof value === 'string' && UUID.test(value) ? value : null; };
export const listMoney = (query: ListQuery, name: string) => matching(query, name, MONEY, 'an amount');
export const listDate = (query: ListQuery, name: string) => {
  const value = matching(query, name, DATE, 'a date (YYYY-MM-DD)');
  if (value === null) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new ListQueryError(`${name} must be a valid date`);
  return value;
};
export const listChoice = <T extends string>(query: ListQuery, name: string, allowed: readonly T[]): T | null => {
  const value = text(query, name);
  if (value !== null && !(allowed as readonly string[]).includes(value)) throw new ListQueryError(`${name} must be one of ${allowed.join(', ')}`);
  return value as T | null;
};
export const listSearch = (query: ListQuery) => {
  const value = text(query, 'search')?.trim() || null;
  if (value && value.length > SEARCH_MAX) throw new ListQueryError(`search must be at most ${SEARCH_MAX} characters`);
  return value;
};

/** Conditions with numbered parameters; `$1` is always the company. A filter without a value adds nothing. */
export class ListFilters {
  readonly values: unknown[];
  private readonly clauses: string[] = [];
  constructor(companyId: string) { this.values = [companyId]; }
  /** Registers a value and returns its placeholder. */
  param(value: unknown): string { return '$' + String(this.values.push(value)); }
  /** `clause` receives the placeholder of the value. */
  add(value: unknown, clause: (placeholder: string) => string): this {
    if (value !== null && value !== undefined) this.clauses.push(clause(this.param(value)));
    return this;
  }
  /** Case-insensitive "contains" on any of the columns; the text is matched literally, never as a pattern. */
  search(value: string | null, columns: readonly string[]): this {
    return this.add(value, (p) => '(' + columns.map((c) => `strpos(lower(COALESCE(${c},'')),lower(${p}::text))>0`).join(' OR ') + ')');
  }
  /** Starts with AND, or is empty. */
  get sql(): string { return this.clauses.map((c) => ` AND ${c}`).join(''); }
}

/** The page actually served, and its offset, once the number of matching rows is known. */
export function servedPage(asked: ListPage, total: number) {
  const pages = Math.max(1, Math.ceil(total / asked.size)), page = Math.min(asked.page, pages);
  return { paging: { page, page_size: asked.size, pages, total }, offset: (page - 1) * asked.size };
}
