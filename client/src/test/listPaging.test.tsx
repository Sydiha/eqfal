import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../i18n';
import { ListPager, pageWindow, useServerPage, useTypedText } from '../components/listPaging';
import { listQuery, type Paging } from '../api/listPage';

vi.unmock('../api/listPage');
vi.mock('../api/listPage', async (original) => await original());

type Page = { rows: number[]; paging: Paging };
const answer = (query: URLSearchParams) => {
  const all = Array.from({ length: query.get('search') ? 60 : 5000 }, (_, i) => i + 1), size = Number(query.get('page_size')), page = Number(query.get('page'));
  return new Response(JSON.stringify({ rows: all.slice((page - 1) * size, page * size), paging: { page, page_size: size, pages: Math.ceil(all.length / size), total: all.length } }));
};
const asked = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.map((c) => String(c[0]));
const serve = () => { const mock = vi.fn(async (url: string) => answer(new URL(url, 'http://x').searchParams)); vi.stubGlobal('fetch', mock); return mock; };
const signedOut = vi.fn();
function List() {
  const [search, setSearch] = useState('');
  const list = useServerPage<Page>('/api/rows', { search: useTypedText(search) }, signedOut, { include: 'open-row' });
  const { load } = list;
  useEffect(() => { void load().catch(() => undefined); }, [load]);
  return <><input aria-label="search" value={search} onChange={(e) => setSearch(e.target.value)} /><p>total {list.total}</p>{!!list.failure && <p>failed</p>}<ul>{list.body?.rows.map((n) => <li key={n}>{n}</li>)}</ul><ListPager current={list.current} count={list.count} className="p" onPage={list.setPage} /></>;
}
afterEach(() => vi.unstubAllGlobals());

describe('paging of long lists', () => {
  it('shows few page buttons, always with the first and the last page', () => {
    expect(pageWindow(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(1, 100)).toEqual([1, 2, 3, 4, 5, 0, 100]);
    expect(pageWindow(50, 100)).toEqual([1, 0, 49, 50, 51, 0, 100]);
    expect(pageWindow(100, 100)).toEqual([1, 0, 96, 97, 98, 99, 100]);
    for (let page = 1; page <= 100; page += 1) expect(pageWindow(page, 100)).toContain(page);
  });
  it('asks the server for 50 of 5,000 records, reaches the last one, and starts again at page 1 with a new filter', async () => {
    const mock = serve();
    render(<List />);
    expect(await screen.findAllByRole('listitem')).toHaveLength(50);
    expect(asked(mock)).toEqual(['/api/rows?page=1&page_size=50&include=open-row']);
    fireEvent.click(screen.getByRole('button', { name: '100' }));
    expect(await screen.findByText('5000')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '100' })).toHaveAttribute('aria-current', 'page');
    for (const text of ['a', 'ab', 'abc']) fireEvent.change(screen.getByLabelText('search'), { target: { value: text } });
    expect(await screen.findByText('total 60')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent(/^1$/);
    expect(asked(mock).slice(1)).toEqual(['/api/rows?page=100&page_size=50&include=open-row', '/api/rows?search=abc&page=1&page_size=50&include=open-row']);
  });
  it('keeps the rows while the next page is on its way, ignores an answer that was overtaken, and reports a failure', async () => {
    const waiting: Array<() => void> = [];
    const mock = vi.fn((url: string) => { const q = new URL(url, 'http://x').searchParams; return q.get('page') === '1' ? Promise.resolve(answer(q)) : q.get('page') === '4' ? Promise.resolve(new Response('{}', { status: 500 })) : new Promise<Response>((done) => waiting.push(() => done(answer(q)))); });
    vi.stubGlobal('fetch', mock);
    render(<List />);
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent(/^1$/);
    fireEvent.click(screen.getByRole('button', { name: '3' }));
    await waitFor(() => expect(waiting).toHaveLength(2));
    waiting[1]!(); await waitFor(() => expect(screen.getAllByRole('listitem')[0]).toHaveTextContent(/^101$/));
    waiting[0]!(); await Promise.resolve();
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent(/^101$/);
    fireEvent.click(screen.getByRole('button', { name: '4' }));
    expect(await screen.findByText('failed')).toBeInTheDocument();
  });
  it('tells the screen that the session ended', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    render(<List />);
    await waitFor(() => expect(signedOut).toHaveBeenCalled());
  });
  it('leaves empty filters out of the question', () => expect(listQuery({ search: 'a b', status: '', type: null, from: undefined })).toBe('search=a+b'));
  it('shows no pager for one page', () => { render(<ListPager current={1} count={1} className="p" onPage={() => {}} />); expect(screen.queryByRole('navigation')).toBeNull(); });
});
