import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { applyPrintPage, downloadCsv, downloadXlsx, type ExportDocument } from '../export/downloadExport';
import type { ExportCell } from '../export/xlsx-builder';
import { loadReportBranding, type ReportBranding } from '../export/branding';
import { useOptionalCompany } from '../context/CompanyContext';
import { EqfalBrandMark } from './EqfalBrand';
import '../export/export.css';
import { formatMoney } from '../money-format';

interface Props {
  language: string;
  /** Null/undefined when there is no report data yet: all buttons stay disabled. */
  document: ExportDocument | (() => Promise<ExportDocument>) | null | undefined;
  /** Needed with a function: a report that is put together only when asked for can fail then. */
  onError?: (reason: unknown) => void;
  landscape?: boolean;
}

const money = (v: string) => formatMoney(v, '0.00');
const show = (c: ExportCell) => (c === null ? '' : typeof c === 'object' ? (c.int ? c.num : money(c.num)) : c);

/** Print-only report: a compact table generated from the same rows as the exports. Hidden on screen. */
function PrintDocument({ doc, ar, logo }: { doc: ExportDocument; ar: boolean; logo: string | null }) {
  const [logoOk, setLogoOk] = useState(true);
  const { rows, layout } = doc;
  const bodyStart = layout.metaEnd + 1;
  const meta = rows.slice(1, layout.metaEnd);
  const body = rows.slice(bodyStart);
  const cols = Math.max(1, ...body.map((r) => r.length));
  const first = layout.headerRows[0] ?? bodyStart;
  const numeric = Array.from({ length: cols }, (_, c) => body.some((r) => typeof r[c] === 'object' && r[c] !== null));
  const kind = (abs: number) => (layout.totalRows.includes(abs) ? 't' : layout.sectionRows.includes(abs) ? 's' : layout.headerRows.includes(abs) ? 'h' : '');
  return <div className="eqfal-print-doc" dir={ar ? 'rtl' : 'ltr'} lang={ar ? 'ar' : 'en'} aria-hidden="true">
    <header className="eqfal-print-header">
      <div className="eqfal-print-company">
        {logo && logoOk && <img className="eqfal-print-logo" src={logo} alt="" onError={() => setLogoOk(false)} />}
        <div className="eqfal-print-titles">
          <div className="eqfal-print-company-name">{show(rows[1]?.[1] ?? null)}</div>
          <h1>{String(rows[0]?.[0] ?? '')}</h1>
        </div>
      </div>
      <div className="eqfal-print-brand"><EqfalBrandMark compact /><span>{ar ? 'إقفال | EQFAL' : 'EQFAL | إقفال'}</span></div>
    </header>
    <dl className="eqfal-print-meta">{meta.map((r, i) => <div key={i}><dt>{show(r[0] ?? null)}</dt><dd>{show(r[1] ?? null)}</dd></div>)}</dl>
    <table>
      <thead>{rows[first] && <tr>{Array.from({ length: cols }, (_, c) => <th key={c} className={numeric[c] ? 'n' : ''}>{show(rows[first]![c] ?? null)}</th>)}</tr>}</thead>
      <tbody>{body.map((r, i) => {
        const abs = bodyStart + i;
        if (abs === first) return null;
        if (r.length === 0) return <tr key={i} className="gap"><td colSpan={cols} /></tr>;
        const k = kind(abs);
        if (r.length === 1) return <tr key={i} className={k || 'note'}><td colSpan={cols}>{show(r[0] ?? null)}</td></tr>;
        return <tr key={i} className={k}>{Array.from({ length: cols }, (_, c) => { const cell = r[c] ?? null; return <td key={c} className={typeof cell === 'object' && cell ? 'n' : ''}>{show(cell)}</td>; })}</tr>;
      })}</tbody>
    </table>
  </div>;
}

export function ExportButtons({ language, document: source, onError, landscape = false }: Props) {
  const ar = language.startsWith('ar');
  const lazy = typeof source === 'function';
  // A report whose rows are not all on screen is put together by the first button pressed.
  const [prepared, setPrepared] = useState<ExportDocument | null>(null);
  const [preparing, setPreparing] = useState(false);
  const doc = lazy ? prepared : source;
  const off = !source || preparing;
  const run = async (use: (ready: ExportDocument) => void) => {
    if (!lazy) { if (source) use(source); return; }
    setPreparing(true);
    try { const ready = await source(); setPrepared(ready); use(ready); } catch (reason) { onError?.(reason); } finally { setPreparing(false); }
  };
  // Optional company branding is loaded in the background; a missing/broken logo only means the fallback header.
  const companyId = useOptionalCompany()?.activeCompanyId ?? null;
  const [branding, setBranding] = useState<ReportBranding | null>(null);
  useEffect(() => {
    setBranding(null);
    if (!companyId) return;
    let live = true;
    void loadReportBranding(companyId).then((b) => { if (live) setBranding(b); }).catch(() => undefined);
    return () => { live = false; };
  }, [companyId]);
  // The print document only exists in the DOM while a print run is in progress.
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    const cleanupPage = applyPrintPage(landscape);
    const done = () => setPrinting(false);
    window.addEventListener('afterprint', done, { once: true });
    window.print();
    return () => { window.removeEventListener('afterprint', done); cleanupPage(); };
  }, [printing, landscape]);
  useEffect(() => { if (!doc) setPrinting(false); }, [doc]);
  return <>
    {doc && printing && createPortal(<PrintDocument doc={doc} ar={ar} logo={branding?.logoDataUrl ?? null} />, document.body)}
    <div className="eqfal-export-actions" role="group" aria-label={ar ? 'تصدير التقرير' : 'Export report'}>
      <button type="button" disabled={off} onClick={() => void run((ready) => downloadXlsx(ready, branding ? { company: branding.logoPng, eqfal: branding.eqfalPng } : undefined))}>{ar ? 'تصدير Excel' : 'Export Excel'}</button>
      <button type="button" disabled={off} onClick={() => void run(downloadCsv)}>{ar ? 'تصدير CSV' : 'Export CSV'}</button>
      <button type="button" disabled={off} onClick={() => void run(() => setPrinting(true))}>{ar ? 'طباعة / PDF' : 'Print / Save PDF'}</button>
    </div>
  </>;
}
