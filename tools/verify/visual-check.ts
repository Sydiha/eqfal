/**
 * Visual self-verification: real server + real database + real browser, synthetic data only.
 *
 *   node tools/verify/with-temp-postgres.js -- npx tsx tools/verify/visual-check.ts [--out <dir>] [--only accounting,sales] [--list]
 *
 * Every screen in SCREENS is captured in Arabic (RTL) and English (LTR), at desktop (1440) and mobile (390) width, together with the forms and
 * dialogs it opens. Each capture is also measured for page overflow, content cut off outside the viewport, dialogs that do not fit, wrong text
 * direction, untranslated keys and browser/API errors. The output (screenshots, report.json, index.html contact sheet) goes to a directory
 * OUTSIDE the repository. The automatic checks only find layout faults: a person or agent must still look at the screenshots.
 *
 * The product UI is not modified. Needs Playwright with Chromium (preinstalled in Claude Code cloud sessions); it is not a project dependency.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { startHarness } from '../../server/test/helpers/http-pg';
import { operationalDate } from '../../server/src/operational-date';

const need = createRequire(__filename);
const { assertDisposableConnection } = need('./disposable-db.js') as { assertDisposableConnection(url: string): Promise<void> };
const REPO = path.resolve(__dirname, '../..');

type Page = any; // Playwright is resolved at run time and is not a dependency of this repository.
type Screen = { name: string; query: string; open?: (page: Page, t: (ar: string, en: string) => string) => Promise<void> };

/** Add a screen here when a task changes it. `open` brings up the form or dialog to capture. */
const press = (ar: string, en: string): Screen['open'] => async (page, t) => { await page.getByRole('button', { name: t(ar, en) }).first().click({ timeout: 5000 }); };
const SCREENS: Screen[] = [
  { name: 'home', query: 'page=home' },
  { name: 'journals', query: 'page=accounting&accountingTab=journals', open: press('إنشاء قيد مسودة', 'Create journal') },
  { name: 'trial-balance', query: 'page=accounting&accountingTab=trial', open: press('عرض التقرير', 'Run report') },
  { name: 'financial-position', query: 'page=accounting&accountingTab=financialPosition', open: press('عرض التقرير', 'Run report') },
  { name: 'accounts', query: 'page=accounting&accountingTab=accounts', open: press('استيراد Excel', 'Import Excel') },
  { name: 'sales', query: 'page=sales', open: press('إضافة فاتورة مبيعات', 'Add sales invoice') },
  { name: 'obligations', query: 'page=obligations&obligationsView=register', open: press('إنشاء ذمة', 'Create obligation') },
  { name: 'aging', query: 'page=obligations&obligationsView=aging&agingSide=receivables' },
  { name: 'bank-transactions', query: 'page=banks&section=transactions', open: press('إضافة حركة بنكية', 'Add bank transaction') },
  { name: 'monthly-close', query: 'page=monthlyClose' },
  // EQFAL-CUSTODY-UI-001: custody with a posted payment, a reversed payment and an unpaid invoice; the form opens with the invoice selected, the second capture shows the reversal dialog.
  { name: 'custody', query: 'page=banks&section=custody', open: async (page) => { await page.locator('.custody-doc-picker__option').first().click({ timeout: 5000 }); } },
  { name: 'custody-reverse', query: 'page=banks&section=custody', open: press('عكس', 'Reverse') },
  { name: 'vat', query: 'page=vat', open: press('إنشاء فترة ضريبية', 'Create VAT period') },
  // EQFAL-UIUX-001: remaining in-scope screens (no dialog to open).
  { name: 'documents', query: 'page=documents&docBucket=all' },
  { name: 'purchases', query: 'page=purchases' },
  { name: 'bank-accounts', query: 'page=banks&section=accounts' },
  { name: 'bank-import', query: 'page=banks&section=import' },
  { name: 'bank-reconciliation', query: 'page=banks&section=reconciliation' },
  { name: 'bank-settlements', query: 'page=banks&section=settlements' },
  { name: 'partners', query: 'page=partners' },
  { name: 'ledger', query: 'page=accounting&accountingTab=ledger' },
  { name: 'profit-or-loss', query: 'page=accounting&accountingTab=profitOrLoss' },
  { name: 'company-profile', query: 'page=companyProfile' },
  { name: 'annual-closing', query: 'page=annualClosing&annualCloseTab=readiness' },
  { name: 'fiscal-years', query: 'page=fiscalYears' },
  { name: 'opening-balances', query: 'page=openingBalances&openingBalanceTab=items' },
  { name: 'access-members', query: 'page=access&accessTab=members' },
  { name: 'access-roles', query: 'page=access&accessTab=roles' },
  { name: 'audit-log', query: 'page=auditLog' },
  { name: 'corrections', query: 'page=corrections' },
  { name: 'assets', query: 'page=assets' },
  { name: 'companies', query: 'page=companies' },
  // EQFAL-UIUX-001 interactive flows: validation errors and the scope-note toggle.
  { name: 'flow-obligation-validation', query: 'page=obligations&obligationsView=register', open: async (page, t) => { await page.getByRole('button', { name: t('إنشاء ذمة', 'Create obligation') }).first().click({ timeout: 5000 }); await page.locator('[role=dialog] button[type=submit]').click({ timeout: 5000 }); } },
  { name: 'flow-audit-reversed-range', query: 'page=auditLog', open: async (page, t) => { const d = page.locator('input.date-input'); await d.nth(0).fill('2026-12-31'); await d.nth(1).fill('2026-01-01'); await page.getByRole('button', { name: t('تطبيق', 'Apply') }).click({ timeout: 5000 }); } },
  { name: 'flow-scope-note-expanded', query: 'page=documents&docBucket=all', open: async (page) => { const b = page.locator('.independent-scope__toggle'); if (await b.isVisible()) await b.click({ timeout: 5000 }); } },
];

const LANGUAGES = [{ lang: 'ar', dir: 'rtl' }, { lang: 'en', dir: 'ltr' }] as const;
const VIEWPORTS = [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }] as const;

function options() {
  const args = process.argv.slice(2);
  const value = (flag: string) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1]; };
  const out = path.resolve(value('--out') ?? path.join(os.tmpdir(), `eqfal-visual-${new Date().toISOString().replace(/[:.]/g, '-')}`));
  if (out === REPO || out.startsWith(REPO + path.sep)) throw new Error('--out must be outside the repository: screenshots are not committed');
  const only = value('--only')?.split(',');
  const unknown = only?.filter((n) => !SCREENS.some((s) => s.name === n));
  if (unknown?.length) throw new Error(`Unknown screen: ${unknown.join(', ')} (use --list)`);
  return { out, screens: only ? SCREENS.filter((s) => only.includes(s.name)) : SCREENS, list: args.includes('--list') };
}

/** One synthetic company with long bilingual names, so clipping and wrapping faults show up. */
async function seed(h: Awaited<ReturnType<typeof startHarness>>) {
  const owner = await h.user('visual');
  await h.q("UPDATE users SET display_name='مستخدم تجريبي' WHERE id=$1", [owner.id]);
  await owner.client.login();
  const co = await h.company('visual', owner.id);
  await h.q("UPDATE companies SET name='Synthetic Trading and Contracting Company', name_ar='شركة تجريبية للتجارة والمقاولات العامة المحدودة' WHERE id=$1", [co]);
  const must = async (method: string, url: string, body: unknown, status = 201) => {
    const r = await owner.client.req(method, url, body);
    if (r.status !== status) throw new Error(`seed ${method} ${url}: ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const year = operationalDate().slice(0, 4);
  const month = `${operationalDate().slice(0, 7)}-01`; // screens open on the current month, so some records belong to it
  const fy = (await must('POST', '/fiscal-years', { name: `FY${year}`, start_date: `${year}-01-01`, end_date: `${year}-12-31` })).fiscalYear.id as string;
  const account = async (code: string, ar: string, en: string, type: string, category: string) =>
    (await h.q<{ id: string }>('INSERT INTO accounts(company_id,code,name,name_ar,name_en,account_type,statement_category) VALUES($1,$2,$3,$4,$3,$5,$6) RETURNING id', [co, code, en, ar, type, category]))[0]!.id;
  const bank = await account('1010', 'البنك - الحساب الجاري الرئيسي', 'Bank - main current account', 'asset', 'current_asset');
  const receivable = await account('1100', 'ذمم العملاء المدينة', 'Trade receivables', 'asset', 'current_asset');
  const capital = await account('3010', 'رأس المال المدفوع', 'Paid-up capital', 'equity', 'equity');
  const revenue = await account('4010', 'إيرادات عقود المقاولات والخدمات الاستشارية', 'Contracting and consulting service revenue', 'revenue', 'revenue');
  const expense = await account('5010', 'مصروفات الإيجار والصيانة والتشغيل', 'Rent, maintenance and operating expenses', 'expense', 'operating_expense');
  await h.postedJournal(co, fy, `${year}-01-01`, owner.id, [[bank, '1250000.00', '0'], [capital, '0', '1250000.00']]);
  await h.postedJournal(co, fy, `${year}-02-28`, owner.id, [[receivable, '1234567.89', '0'], [revenue, '0', '1234567.89']]);
  await h.postedJournal(co, fy, `${year}-03-31`, owner.id, [[expense, '98765.43', '0'], [bank, '0', '98765.43']]);
  await h.postedJournal(co, fy, month, owner.id, [[receivable, '245000.75', '0'], [revenue, '0', '245000.75']]);
  const party = async (name: string, type: string) => (await h.q<{ id: string }>('INSERT INTO counterparties(company_id,name,type,is_active,created_by_user_id) VALUES($1,$2,$3,true,$4) RETURNING id', [co, name, type, owner.id]))[0]!.id;
  const customer = await party('مؤسسة العميل التجريبي للتوريدات الصناعية والتجارية', 'customer');
  await party('Synthetic Supplier for Industrial Equipment Ltd', 'supplier');
  await must('POST', '/invoices', { direction: 'sales', counterparty_id: customer, issue_date: `${year}-03-31`, tax_point_date: `${year}-03-31`,
    lines: [{ description: 'خدمات استشارية وإشراف هندسي - Consulting', quantity: '3', unit_price: '12345.67', vat_rate: '15', vat_treatment: 'standard' }] });
  for (const [due, amount] of [[`${year}-01-31`, '15000.00'], [`${year}-12-31`, '245000.75'], [month, '7500.50']]) {
    await h.q("INSERT INTO obligations(company_id,counterparty_id,direction,source_type,original_amount,recognized_on,due_on,verification_status,created_by_user_id) VALUES($1,$2,'receivable','manual',$3,$4,$5,'confirmed',$6)",
      [co, customer, amount, due === month ? month : `${year}-01-01`, due, owner.id]);
  }
  const bankAccount = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'البنك التجريبي - الحساب الجاري','SAR',$2) RETURNING id", [co, owner.id]))[0]!.id;
  for (const [day, direction, amount] of [[month.slice(5), 'incoming', '150000.00'], ['02-28', 'outgoing', '98765.43']]) {
    await must('POST', '/bank-transactions/manual', { bank_account_id: bankAccount, transaction_date: `${year}-${day}`, direction, category: 'other', amount, description: 'حوالة تجريبية طويلة الوصف - Synthetic transfer', reference: 'REF-000123456' });
  }

  // Custody scenario (EQFAL-CUSTODY-UI-001): funded custody, two recognised supplier invoices, one posted payment, one reversed payment.
  const supplier = (await h.q<{ id: string }>("SELECT id FROM counterparties WHERE company_id=$1 AND type='supplier'", [co]))[0]!.id;
  const typed = async (code: string, ar: string, en: string, type: string, category: string) => { const id = await account(code, ar, en, type, category); await h.q("UPDATE accounts SET cash_flow_category='operating' WHERE id=$1", [id]); return id; };
  const payable = await typed('2010', 'ذمم الموردين الدائنة', 'Trade payables', 'liability', 'current_liability');
  const custodyAccount = await typed('1150', 'العهد النقدية لدى الموظفين', 'Staff cash custody', 'asset', 'current_asset');
  await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [bank]);
  await h.q('INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,$4,$5)', [co, bankAccount, bank, '2020-01-01', owner.id]);
  await must('PUT', '/custody/account-mapping', { account_id: custodyAccount }, 200);
  const journalWith = async (date: string, lines: Array<[string, string, string]>, extra: Record<string, unknown>) => {
    const j = await must('POST', '/journals', { fiscal_year_id: fy, accounting_date: date, description: 'synthetic', ...extra });
    const put = await owner.client.req('PUT', `/journals/${j.id}/lines`, { lines: lines.map(([account_id, debit, credit]) => ({ account_id, debit, credit, memo: null })) }, { 'if-match': String(j.version ?? 1) });
    if (put.status !== 200) throw new Error(`seed PUT journal lines: ${put.status} ${JSON.stringify(put.json)}`);
    await must('POST', `/journals/${j.id}/post`, {}, 200);
  };
  const invoice = async (name: string, total: string, date: string) => {
    const doc = (await h.q<{ id: string }>("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id,reference_number) VALUES($1,$2,$3,'application/pdf',10,$4,$5,'approved','expense',$6,$7,$8,$9) RETURNING id",
      [co, owner.id, name, `vis-${name}`, 'e'.repeat(64), date, total, supplier, name.replace('.pdf', '')]))[0]!.id;
    const ob = (await must('POST', '/obligations', { direction: 'payable', counterparty_id: supplier, document_id: doc, original_amount: total, recognized_on: date, verification_status: 'confirmed', source_type: 'document' })).id as string;
    await journalWith(date, [[expense, total, '0'], [payable, '0', total]], { source_type: 'obligation', source_id: ob });
    return doc;
  };
  const fundingTx = (await h.q<{ id: string }>("SELECT id FROM bank_transactions WHERE company_id=$1 AND amount<0 ORDER BY transaction_date LIMIT 1", [co]))[0]!.id;
  const custody = (await must('POST', '/custodies', { bank_transaction_id: fundingTx, purpose: 'عهدة موقع المشروع - Project site petty cash', recipient_user_id: owner.id })).custody.id as string;
  const fundingMatch = (await h.q<{ id: string }>("SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1 AND match_type='custody_funding'", [fundingTx]))[0]!.id;
  await journalWith(`${year}-02-28`, [[custodyAccount, '98765.43', '0'], [bank, '0', '98765.43']], { source_type: 'custody_funding', source_id: fundingMatch });
  const invA = await invoice('INV-1001-Office-Supplies-and-Stationery.pdf', '4600.00', `${year}-03-01`);
  const invB = await invoice('INV-1002-Vehicle-Maintenance.pdf', '1250.50', `${year}-03-02`);
  await invoice('INV-1003-Site-Equipment-Rental.pdf', '23500.00', `${year}-03-03`);
  for (const [doc, amount, date, reverseOn] of [[invA, '2000.00', `${year}-03-05`, null], [invB, '1250.50', `${year}-03-06`, `${year}-03-08`]] as const) {
    const created = await must('POST', `/custodies/${custody}/payments`, { document_id: doc, amount, payment_date: date });
    await journalWith(date, [[payable, amount, '0'], [custodyAccount, '0', amount]], { source_type: 'custody_payment', source_id: created.payment.id });
    if (reverseOn) await must('POST', `/custodies/${custody}/payments/${created.payment.id}/reverse`, { reversal_date: reverseOn, reason: 'سداد مكرر - duplicate payment' }, 200);
  }
  return { cookie: owner.client.cookie, email: owner.email };
}

/** Runs in the browser. Reports layout faults of what is currently shown. */
function measure(expectedDir: string) {
  const issues: string[] = [];
  const root = document.documentElement;
  const width = root.clientWidth;
  const label = (el: Element) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`;
  if (getComputedStyle(root).direction !== expectedDir) issues.push(`direction is ${getComputedStyle(root).direction}, expected ${expectedDir}`);
  if (root.scrollWidth > width + 1) issues.push(`page overflows horizontally: ${root.scrollWidth}px in ${width}px`);
  const reachable = (el: Element) => { // inside a container the user can scroll sideways
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (/(auto|scroll)/.test(getComputedStyle(p).overflowX) && p.scrollWidth > p.clientWidth) return true;
    return false;
  };
  const screenReaderOnly = (el: Element) => { // kept for assistive technology inside a clipped 1px box
    for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) { const s = getComputedStyle(p); if (s.overflow === 'hidden' && p.clientWidth <= 2 && p.clientHeight <= 2) return true; }
    return false;
  };
  const seen = new Set<string>();
  for (const el of Array.from(document.body.querySelectorAll('button,a,input,select,textarea,th,td,h1,h2,h3,p,label,[role=dialog]'))) {
    const box = el.getBoundingClientRect(); const style = getComputedStyle(el);
    if (box.width < 2 || box.height < 2 || style.visibility === 'hidden' || Number(style.opacity) === 0 || !(el as any).checkVisibility?.()) continue;
    const cut = box.left < -1 || box.right > width + 1;
    if (!cut || reachable(el) || screenReaderOnly(el)) continue;
    if (el.closest('[aria-hidden=true],[inert]') || box.right <= 0 || box.left >= width) continue; // parked off-screen on purpose (closed drawer, skip link)
    const key = label(el); if (seen.has(key)) continue; seen.add(key);
    issues.push(`cut off at the viewport edge: ${key} [${Math.round(box.left)}..${Math.round(box.right)}] of ${width}`);
  }
  for (const d of Array.from(document.querySelectorAll('[role=dialog]'))) {
    const box = d.getBoundingClientRect(); if (box.width < 2) continue;
    if (box.height > innerHeight + 1 && !/(auto|scroll)/.test(getComputedStyle(d).overflowY)) {
      let p = d.parentElement, ok = false; for (; p; p = p.parentElement) if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) ok = true;
      if (!ok) issues.push(`dialog is taller than the screen and cannot scroll: ${label(d)}`);
    }
  }
  const text = (document.body as HTMLElement).innerText;
  const keys = text.match(/(?:^|\s)[a-z][A-Za-z0-9]+(?:\.[a-z][A-Za-z0-9_]+){1,4}(?=\s|$)/g);
  if (keys) issues.push(`possible untranslated keys: ${Array.from(new Set(keys.map((k) => k.trim()))).slice(0, 5).join(', ')}`);
  return issues;
}

async function main() {
  const { out, screens, list } = options();
  if (list) { console.log(SCREENS.map((s) => s.name).join('\n')); return; }
  if (!process.env['DATABASE_URL']) throw new Error('No temporary database. Run through: node tools/verify/with-temp-postgres.js -- npx tsx tools/verify/visual-check.ts');
  await assertDisposableConnection(process.env['DATABASE_URL']);
  let chromium: any;
  try { ({ chromium } = need('playwright')); } catch { throw new Error('Playwright is not available here. Report visual verification as NOT VERIFIED.'); }

  const h = await startHarness();
  const session = await seed(h);
  fs.mkdirSync(out, { recursive: true });
  // The production bundle, built outside the repository and served from one origin with the API behind it.
  const { build, preview } = await import('vite');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'eqfal-visual-dist-'));
  await build({ configFile: false, root: path.join(REPO, 'client'), plugins: [(await import('@vitejs/plugin-react')).default()], logLevel: 'error', build: { outDir: dist, emptyOutDir: true, reportCompressedSize: false, chunkSizeWarningLimit: 1e5 } });
  const web = await preview({ configFile: false, root: path.join(REPO, 'client'), logLevel: 'error', build: { outDir: dist }, preview: { host: '127.0.0.1', port: 0, proxy: { '/api': h.base } } });
  const origin = `http://127.0.0.1:${(web.httpServer.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  const report: Array<{ file: string; screen: string; lang: string; viewport: string; issues: string[]; heading?: string }> = [];
  try {
    const [name, value] = session.cookie.split('=') as [string, string];
    // The four language/viewport combinations run side by side; each has its own browser context.
    await Promise.all(LANGUAGES.flatMap(({ lang, dir }) => VIEWPORTS.map(async (viewport) => {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: 2, locale: lang === 'ar' ? 'ar-SA' : 'en-GB', timezoneId: 'Asia/Riyadh' });
      await context.addInitScript('globalThis.__name = (f) => f'); // helper that tsx/esbuild adds to functions sent to the page
      await context.addInitScript((l: string) => localStorage.setItem('eqfal-lang', l), lang);
      const page = await context.newPage();
      let errors: string[] = [];
      page.on('pageerror', (e: Error) => errors.push(`page error: ${e.message}`));
      // "networkidle" is not usable: the app leaves some error bodies unread, which Playwright counts as still loading.
      let pending = 0; let last = Date.now();
      const isApi = (r: any) => new URL(r.url()).pathname.startsWith('/api/');
      page.on('request', (r: any) => { if (isApi(r)) { pending++; last = Date.now(); } });
      page.on('requestfailed', (r: any) => { if (isApi(r) && !r.existingResponse?.()) { pending--; last = Date.now(); } });
      const settled = async () => {
        for (const start = Date.now(); Date.now() - start < 10_000; await page.waitForTimeout(50)) if (pending <= 0 && Date.now() - last > 400) return;
        errors.push('the API requests of this screen did not finish within 10 s');
      };
      page.on('response', (r: any) => { if (isApi(r)) { pending--; last = Date.now(); } if (r.status() >= 500 || (r.status() === 404 && isApi(r) && !r.url().endsWith('/logo'))) errors.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`); });
      const inspect = () => page.evaluate(`(${measure.toString()})(${JSON.stringify(dir)})`);
      const capture = async (screen: string, act: () => Promise<void>) => {
        errors = []; pending = 0; last = Date.now();
        const file = `${screen}-${lang}-${viewport.name}.png`;
        try { await act(); } catch (e) { errors.push(`could not open: ${(e as Error).message.split('\n')[0]}`); }
        await settled();
        await page.evaluate(() => (document as any).fonts.ready);
        await page.waitForTimeout(300); // transitions
        const issues = [...errors, ...(await inspect())];
        const dialog = await page.locator('[role=dialog]:visible').count();
        await page.screenshot({ path: path.join(out, file), fullPage: !dialog });
        const heading = await page.evaluate(() => { const h = Array.from(document.querySelectorAll('h1,h2')).find((e) => (e as any).checkVisibility?.() && !e.closest('[role=dialog]')); return h ? `${getComputedStyle(h).fontSize}/${getComputedStyle(h).fontWeight} ${h.tagName.toLowerCase()} top=${Math.round(h.getBoundingClientRect().top + scrollY)} cls=${(h as HTMLElement).className} parent=${(h.parentElement as HTMLElement).className}` : ''; });
        report.push({ file, screen, lang, viewport: viewport.name, issues, heading });
        console.log(`${issues.length ? 'CHECK' : 'ok   '} ${file}${issues.map((i) => `\n        ${i}`).join('')}`);
      };
      await capture('login', () => page.goto(origin));
      // Prove the detector works in this very browser: a planted fault must be reported, otherwise "ok" means nothing.
      await page.evaluate(() => { const b = document.createElement('button'); b.id = 'planted-fault'; b.style.cssText = 'position:absolute;top:0;inset-inline-start:50px;width:3000px'; b.textContent = 'x'; document.body.append(b); });
      const planted: string[] = await inspect();
      if (!planted.some((i) => i.includes('planted-fault'))) throw new Error(`The layout detector missed a planted fault (${lang} ${viewport.name})`);
      await context.addCookies([{ name, value, url: origin }]);
      for (const screen of screens) {
        await capture(screen.name, async () => { await page.goto(`${origin}/?${screen.query}`); });
        if (screen.open) await capture(`${screen.name}-form`, () => screen.open!(page, (ar, en) => (lang === 'ar' ? ar : en)));
      }
      await context.close();
    })));
  } finally {
    await browser.close(); web.httpServer.close(); h.close(); await h.db.end();
    fs.rmSync(dist, { recursive: true, force: true });
  }
  const flagged = report.filter((r) => r.issues.length);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>EQFAL visual check</title><style>body{font:14px sans-serif;margin:16px}section{display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap}figure{margin:0;border:1px solid #ccc;padding:6px;max-width:420px}img{max-width:100%;max-height:520px}li{color:#b00}</style>${
    Array.from(new Set(report.map((r) => r.screen))).map((s) => `<h2>${esc(s)}</h2><section>${report.filter((r) => r.screen === s).map((r) => `<figure><figcaption>${r.lang} ${r.viewport}</figcaption><a href="${r.file}"><img src="${r.file}" loading="lazy"></a><ul>${r.issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></figure>`).join('')}</section>`).join('')}`);
  console.log(`\n${report.length} captures, ${flagged.length} flagged. Screenshots: ${out}`);
  if (flagged.length) process.exitCode = 1;
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
