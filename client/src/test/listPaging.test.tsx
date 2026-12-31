import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import '../i18n';
import { ListPager, pageWindow, usePagedRows } from '../components/listPaging';

const all = Array.from({ length: 5000 }, (_, i) => i + 1);
function List() {
  const [filter, setFilter] = useState('');
  const rows = filter ? all.slice(0, 60) : all;
  const { pageRows, current, count, setPage } = usePagedRows(rows, filter);
  return <><button onClick={() => setFilter('x')}>filter</button><p>total {rows.length}</p><ul>{pageRows.map((n) => <li key={n}>{n}</li>)}</ul><ListPager current={current} count={count} className="p" onPage={setPage} /></>;
}

describe('paging of long lists', () => {
  it('shows few page buttons, always with the first and the last page', () => {
    expect(pageWindow(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(1, 100)).toEqual([1, 2, 3, 4, 5, 0, 100]);
    expect(pageWindow(50, 100)).toEqual([1, 0, 49, 50, 51, 0, 100]);
    expect(pageWindow(100, 100)).toEqual([1, 0, 96, 97, 98, 99, 100]);
    for (let page = 1; page <= 100; page += 1) expect(pageWindow(page, 100)).toContain(page);
  });
  it('draws 50 of 5,000 records, reaches the last one, and starts again at page 1 with a new filter', () => {
    render(<List />);
    expect(screen.getAllByRole('listitem')).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: '100' }));
    expect(screen.getAllByRole('listitem').at(-1)).toHaveTextContent('5000');
    expect(screen.getByRole('button', { name: '100' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByText('filter'));
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent(/^1$/);
    expect(screen.getByRole('button', { name: '2' })).toBeInTheDocument();
  });
  it('shows no pager for one page', () => { render(<ListPager current={1} count={1} className="p" onPage={() => {}} />); expect(screen.queryByRole('navigation')).toBeNull(); });
});
