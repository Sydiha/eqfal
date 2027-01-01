import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, parseApiError, toApiError } from '../api/apiError';
import { fetchListPage, listQuery, type ListParams, type Paging } from '../api/listPage';

export const LIST_PAGE_SIZE = 50;

/** First, last and the pages around the current one. 0 marks a gap. A list of 500 pages shows at most seven buttons. */
export function pageWindow(current: number, count: number): number[] {
  if (count <= 7) return Array.from({ length: count }, (_, i) => i + 1);
  const from = Math.max(2, Math.min(current - 1, count - 4)), to = Math.min(count - 1, Math.max(current + 1, 5));
  return [1, ...(from > 2 ? [0] : []), ...Array.from({ length: to - from + 1 }, (_, i) => from + i), ...(to < count - 1 ? [0] : []), count];
}

/** Numbered page buttons, without the previous/next arrows and without a wrapper, for a screen that has its own. */
export function PageNumbers({ current, count, activeClass, onPage }: { current: number; count: number; activeClass: string; onPage: (page: number) => void }) {
  return <>{pageWindow(current, count).map((n, i) => n === 0 ? <span key={`gap-${i}`} aria-hidden="true">…</span>
    : <Fragment key={n}><button type="button" className={n === current ? activeClass : undefined} aria-current={n === current ? 'page' : undefined} onClick={() => onPage(n)}>{n}</button></Fragment>)}</>;
}

/** Waits until typing pauses, so a search asks the server once. An emptied field counts at once. */
export function useTypedText(value: string, delay = 250) {
  const [settled, setSettled] = useState(value);
  useEffect(() => { const timer = window.setTimeout(() => setSettled(value), delay); return () => window.clearTimeout(timer); }, [value, delay]);
  return value === '' ? '' : settled;
}

/**
 * One page of a list that the server filters. The screen calls `load` for the first page and after a change; from then on a new filter or page is asked for by itself,
 * and the rows on screen stay until the answer arrives. A new filter starts at the first page, and an answer that was overtaken by a later question is ignored.
 * `include` names the record that is open on the screen: it comes back with any page.
 */
export function useServerPage<B extends { paging: Paging }>(url: string, filters: ListParams, onUnauthorized: () => void, { size = LIST_PAGE_SIZE, include = null }: { size?: number; include?: string | null } = {}) {
  const query = listQuery(filters);
  const [asked, setAsked] = useState({ query, page: 1 });
  const page = asked.query === query ? asked.page : 1;
  const key = `${query}${query && '&'}page=${page}&page_size=${size}`;
  const [body, setBody] = useState<B | null>(null), [busy, setBusy] = useState(false), [failure, setFailure] = useState<unknown>(null);
  const now = useRef({ key, include, onUnauthorized });
  now.current = { key, include, onUnauthorized };
  const sent = useRef<string | null>(null), turn = useRef(0);
  const load = useCallback(async (also?: string | null): Promise<B> => {
    const mine = ++turn.current, wanted = now.current.key, kept = also ?? now.current.include;
    sent.current = wanted; setBusy(true);
    try {
      const response = await fetchListPage(url, kept ? `${wanted}&include=${kept}` : wanted).catch((reason) => { throw toApiError(reason); });
      if (response.status === 401) { now.current.onUnauthorized(); throw new ApiError({ status: 401 }); }
      if (!response.ok) throw await parseApiError(response);
      const next = await response.json() as B;
      if (mine === turn.current) { setBody(next); setFailure(null); }
      return next;
    } finally { if (mine === turn.current) setBusy(false); }
  }, [url]);
  useEffect(() => { if (sent.current !== null && sent.current !== key) void load().catch((reason) => { if (sent.current === key) setFailure(reason); }); }, [key, load]);
  const setPage = (next: number) => setAsked({ query, page: next });
  return { body, busy, failure, query, load, setPage, current: body?.paging.page ?? 1, count: body?.paging.pages ?? 1, total: body?.paging.total ?? 0 };
}

export function ListPager({ current, count, className, onPage }: { current: number; count: number; className: string; onPage: (page: number) => void }) {
  const { t, i18n } = useTranslation(), ar = i18n.language.startsWith('ar');
  if (count <= 1) return null;
  return <nav className={className} aria-label={t('invoiceWorkspace.pagination.label')}>
    <button type="button" aria-label={t('invoiceWorkspace.pagination.previous')} disabled={current <= 1} onClick={() => onPage(current - 1)}>{ar ? '›' : '‹'}</button>
    <PageNumbers current={current} count={count} activeClass="is-current" onPage={onPage} />
    <button type="button" aria-label={t('invoiceWorkspace.pagination.next')} disabled={current >= count} onClick={() => onPage(current + 1)}>{ar ? '‹' : '›'}</button>
  </nav>;
}
