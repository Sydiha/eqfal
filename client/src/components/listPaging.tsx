import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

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

/** One page of a filtered list. Filters, counts and totals keep using the whole list; a new filter (`resetKey`) starts at the first page. */
export function usePagedRows<T>(rows: readonly T[], resetKey: unknown, size = LIST_PAGE_SIZE) {
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [resetKey]);
  const count = Math.max(1, Math.ceil(rows.length / size)), current = Math.min(page, count);
  return { pageRows: rows.slice((current - 1) * size, current * size), current, count, setPage };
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
