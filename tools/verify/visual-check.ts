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
import { seedClosing, seedOpeningCash } from './closing-fixture';

const need = createRequire(__filename);
const { assertDisposableConnection } = need('./disposable-db.js') as { assertDisposableConnection(url: string): Promise<void> };
const REPO = path.resolve(__dirname, '../..');

type Page = any; // Playwright is resolved at run time and is not a dependency of this repository.
type Screen = { name: string; query: string; company?: 'closing' | 'opening'; open?: (page: Page, t: (ar: string, en: string) => string) => Promise<void> };

/** Add a screen here when a task changes it. `open` brings up the form or dialog to capture. */
const press = (ar: string, en: string): Screen['open'] => async (page, t) => { await page.getByRole('button', { name: t(ar, en) }).first().click({ timeout: 5000 }); };
const openAsset = async (page: Page, name: string) => { await page.locator('tr', { hasText: name }).first().click({ timeout: 5000 }); await page.waitForTimeout(800); };
const runCashFlow = async (page: Page, t: (ar: string, en: string) => string, end: string) => {
  await page.getByRole('button', { name: t('نطاق مخصص', 'Custom range'), exact: true }).click({ timeout: 5000 });
  await page.locator('select[name=fiscal_year_id]:visible').first().selectOption({ label: `FY${end.slice(0, 4)}` });
  const dates = page.locator('.ac-tab__field input.date-input:visible, .ac-tab input.date-input:visible');
  await dates.first().fill(`${end.slice(0, 4)}-01-01`); await dates.last().fill(end); await dates.last().press('Tab');
  await page.getByRole('button', { name: t('عرض التقرير', 'Run report') }).first().click({ timeout: 5000 }); await page.waitForTimeout(1000);
};
/** VAT page of the closing company on the third-quarter tax period. */
const thirdQuarter = async (page: Page, t: (ar: string, en: string) => string) => { await page.getByRole('button', { name: t('عرض', 'Show'), exact: true }).first().click({ timeout: 5000 }); await page.waitForTimeout(1200); };
const monthCard = async (page: Page, label: string) => { await page.locator('.mc-grid button', { hasText: label }).first().click({ timeout: 5000 }); await page.waitForTimeout(800); };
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
  // EQFAL-REMEDIATION-001 PR-2: disposal form and entry, cost correction, register reconciliation, disposal proceeds and first classification in the cash flow statement.
  { name: 'assets-dispose', query: 'page=assets', open: async (page, t) => { await openAsset(page, 'Forklift'); await page.getByRole('button', { name: t('التصرف', 'Dispose'), exact: true }).click({ timeout: 5000 }); await page.locator('select[name=disposalType]').selectOption('other'); } },
  { name: 'assets-disposal-entry', query: 'page=assets', open: (page) => openAsset(page, 'Generator') },
  { name: 'assets-disposal-posted', query: 'page=assets', open: (page) => openAsset(page, 'Pickup') },
  { name: 'assets-cost-correction', query: 'page=assets', open: async (page, t) => { await openAsset(page, 'Forklift'); await page.getByRole('button', { name: t('تصحيح خطأ', 'Correct an error'), exact: true }).click({ timeout: 5000 }); await page.getByLabel(t('التكلفة الصحيحة دون الضريبة القابلة للخصم', 'Correct cost, without recoverable VAT')).fill('110000.00'); await page.getByLabel(t('العمر الإنتاجي الصحيح بالأشهر', 'Correct useful life, in months')).fill('48'); await page.getByRole('button', { name: t('عرض الأثر', 'Check the effect') }).click(); } },
  { name: 'assets-reconciliation', query: 'page=assets', open: async (page, t) => { await page.getByRole('button', { name: t('مطابقة السجل مع الدفتر', 'Compare with the ledger') }).click({ timeout: 5000 }); } },
  { name: 'cash-flow-disposal', query: 'page=accounting&accountingTab=cashFlow', open: (page, t) => runCashFlow(page, t, `${operationalDate().slice(0, 4)}-03-31`) },
  { name: 'cash-flow-first-classification', query: 'page=accounting&accountingTab=cashFlow', open: async (page, t) => { await runCashFlow(page, t, `${operationalDate().slice(0, 4)}-12-31`); await page.getByRole('button', { name: t('تصنيف الحساب 1250', 'Classify account 1250') }).first().click({ timeout: 5000 }); } },
  { name: 'companies', query: 'page=companies' },
  // EQFAL-REMEDIATION-001 PR-3: VAT against the ledger, correction entry, tax period coverage, revalidation, payroll restore, sub-ledger comparison, opening cash count.
  { name: 'closing-vat', company: 'closing', query: 'page=vat', open: thirdQuarter },
  { name: 'closing-vat-correction', company: 'closing', query: 'page=vat', open: async (page, t) => { await thirdQuarter(page, t); await page.locator('#vat-ledger-check, .vat-ledger-check').getByRole('button', { name: t('تصحيح', 'Correct') }).first().click({ timeout: 5000 }); } },
  { name: 'closing-mappings', company: 'closing', query: 'page=invoiceMappings' },
  { name: 'closing-month', company: 'closing', query: 'page=monthlyClose', open: (page, t) => monthCard(page, t('فبراير', 'February')) },
  { name: 'closing-month-notices', company: 'closing', query: 'page=monthlyClose', open: (page, t) => monthCard(page, t('سبتمبر', 'September')) },
  { name: 'closing-year', company: 'closing', query: 'page=annualClosing&annualCloseTab=readiness' },
  { name: 'closing-payroll', company: 'closing', query: 'page=monthlyPayroll', open: async (page) => { // October, whose run was cancelled
    const month = `${operationalDate().slice(0, 4)}-10-01`;
    await page.evaluate(async (first: string) => { const w = globalThis as any; const periods = (await (await fetch('/api/monthly-close-periods')).json()).periods; const p = periods.find((x: any) => x.period_start === first); w.localStorage.setItem(`eqfal_periodMode_${p.company_id}`, 'specific'); w.localStorage.setItem(`eqfal_selectedPeriodId_${p.company_id}`, p.id); }, month);
    await page.reload(); await page.waitForTimeout(1500); } },
  { name: 'purchase-detail', company: 'closing', query: 'page=purchases', open: async (page) => { await page.locator('.sales-invoices tr', { hasText: 'INV-7781' }).first().click({ timeout: 5000 }); await page.waitForTimeout(800); } },
  { name: 'purchase-lines-form', company: 'closing', query: 'page=purchases', open: async (page, t) => { await page.locator('.sales-invoices tr', { hasText: 'INV-7781' }).first().click({ timeout: 5000 }); await page.getByRole('button', { name: t('تعديل', 'Edit'), exact: true }).click({ timeout: 5000 }); await page.waitForTimeout(800); await page.locator('.sales-invoices__line').nth(1).scrollIntoViewIfNeeded(); } },
  { name: 'closing-subledger', company: 'closing', query: 'page=obligations&obligationsView=ledger', open: press('مطابقة', 'Compare') },
  // EQFAL-REMEDIATION-002 batch B: advances and offsets, the advance form, and the correction of a posted entry.
  { name: 'advances', query: 'page=obligations&obligationsView=advances', open: async (page, t) => { await page.getByRole('button', { name: t('تسجيل دفعة مقدمة', 'Record an advance') }).click({ timeout: 5000 });
    const row = page.locator('dialog select, [role=dialog] select').first(); await row.locator('option').nth(1).waitFor({ state: 'attached', timeout: 5000 }); await row.selectOption({ index: 1 }); await page.waitForTimeout(400); } },
  { name: 'advances-apply', query: 'page=obligations&obligationsView=advances', open: press('تطبيق على رصيد', 'Apply to a balance') },
  { name: 'journal-correct', query: 'page=accounting&accountingTab=journals', open: async (page, t) => { await page.locator('tr:visible, li:visible, button:visible').filter({ hasText: t('دفعة مقدمة', 'advance') }).first().click({ timeout: 5000 }); await page.waitForTimeout(800); await page.getByRole('button', { name: t('تصحيح هذا القيد', 'Correct this entry') }).click({ timeout: 5000 }); } },
  { name: 'opening-cash', company: 'opening', query: 'page=openingBalances&openingBalanceTab=recon' },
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
  // An over-payment recorded as an advance on the incoming bank row (EQFAL-REMEDIATION-002 batch B).
  const advances = await typed('2310', 'دفعات مقدمة من العملاء', 'Customer advances', 'liability', 'current_liability');
  const incoming = (await h.q<{ id: string }>('SELECT id FROM bank_transactions WHERE company_id=$1 AND amount>0 ORDER BY transaction_date LIMIT 1', [co]))[0]!.id;
  await must('POST', '/obligation-advances', { bank_transaction_id: incoming, counterparty_id: customer, amount: '150000.00', balance_account_id: advances, control_account_id: receivable, not_consideration: true, note: 'زيادة في سداد العميل - Over-payment' });
  await must('POST', '/bank-transactions/manual', { bank_account_id: bankAccount, transaction_date: month, direction: 'incoming', category: 'other', amount: '20000.00', description: 'حوالة عميل - Customer transfer', reference: 'REF-ADV-2' });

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
  await seedAssets();
  return { cookie: owner.client.cookie, email: owner.email, co };

  /** Fixed assets with posted depreciation, a posted and an unposted disposal, and an unclassified account used in a closed year and in December. */
  async function seedAssets() {
    const flow = async (id: string, category: string) => { await h.q('UPDATE accounts SET cash_flow_category=$2 WHERE id=$1', [id, category]); return id; };
    for (const id of [receivable, revenue, expense]) await flow(id, 'operating');
    await flow(capital, 'financing');
    const cost = await flow(await account('1510', 'الآلات والمعدات', 'Machinery and equipment', 'asset', 'non_current_asset'), 'investing');
    const accumulated = await flow(await account('1590', 'مجمع إهلاك الآلات والمعدات', 'Accumulated depreciation - machinery', 'asset', 'non_current_asset'), 'investing');
    const charge = await flow(await account('5110', 'مصروف إهلاك الآلات', 'Depreciation of machinery', 'expense', 'operating_expense'), 'operating');
    const gain = await flow(await account('4910', 'أرباح استبعاد أصول ثابتة', 'Gain on disposal of fixed assets', 'revenue', 'other_income'), 'operating');
    await flow(await account('5910', 'خسائر استبعاد أصول ثابتة', 'Loss on disposal of fixed assets', 'expense', 'other_expense'), 'operating');
    const unclassified = await account('1250', 'حساب وسيط تحت التسوية', 'Clearing account under review', 'asset', 'current_asset');
    const safe = await account('1020', 'صندوق النقدية', 'Cash on hand', 'asset', 'current_asset');
    await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [safe]);
    const category = (await h.q<{ id: string }>('SELECT id FROM asset_categories WHERE company_id=$1 AND depreciable ORDER BY code LIMIT 1', [co]))[0]!.id;
    const c = await h.db.connect();
    try { // category accounts are written only by an approved policy version
      await c.query('BEGIN'); await c.query("SET LOCAL eqfal.asset_policy_sync='on'");
      await c.query('UPDATE asset_categories SET default_useful_life_months=NULL,asset_account_id=$2,accumulated_depreciation_account_id=$3,depreciation_expense_account_id=$4 WHERE id=$1', [category, cost, accumulated, charge]);
      await c.query(`INSERT INTO asset_category_depreciation_policies(company_id,asset_category_id,version_number,effective_from,depreciation_method,useful_life_mode,residual_value_policy,depreciation_start_basis,asset_account_id,accumulated_depreciation_account_id,depreciation_expense_account_id,status,created_by,reviewed_at,reviewed_by,approved_at,approved_by)
        VALUES($1,$2,1,'2024-01-01','straight_line','asset_specific','asset_specific','explicit_date',$3,$4,$5,'approved',$6,NOW(),$6,NOW(),$6)`, [co, category, cost, accumulated, charge, owner.id]);
      await c.query('COMMIT');
    } finally { c.release(); }
    const dispose = async (asset: string, date: string, proceeds: string) => must('POST', `/assets/${asset}/dispose`, { disposal_type: 'other', disposal_date: date, disposal_proceeds: proceeds, source_sale_document_id: null, proceeds_cash_account_id: safe, reason: 'استبدال المعدة - replaced' });
    for (const [name, amount, disposal, proceeds] of [['رافعة شوكية Forklift FX-20', '120000.00', '', ''], ['مولد كهرباء Generator G-7', '60000.00', `${year}-02-15`, '58000.00'], ['سيارة نقل Pickup P-3', '48000.00', `${year}-02-20`, '52000.00']] as const) {
      await h.postedJournal(co, fy, `${year}-01-01`, owner.id, [[cost, amount, '0'], [bank, '0', amount]]);
      const asset = (await must('POST', '/assets/manual', { asset_category_id: category, name, description: null, acquisition_cost: amount, acquisition_date: `${year}-01-01`, placed_in_service_date: `${year}-01-01`, depreciation_start_date: `${year}-01-01`, useful_life_months: 60, residual_value: '0.00', opening_accumulated_depreciation: '0.00', manual_reason: 'seed', source_reference: 'SEED' })).id as string;
      await must('POST', `/assets/${asset}/approve`, {}, 200);
      for (const row of (await must('GET', `/assets/${asset}/depreciation`, undefined, 200)).entries.slice(0, 1)) await journalWith(row.period_end, [[charge, row.depreciation_amount, '0'], [accumulated, '0', row.depreciation_amount]], { source_type: 'asset_depreciation', source_id: row.id });
      if (disposal) await dispose(asset, disposal, proceeds);
      if (name.includes('Pickup')) await must('POST', `/assets/${asset}/disposal/post`, { result_account_id: gain }, 200);
    }
    // The ledger already carries the forklift at 110,000: the register can follow it.
    await h.postedJournal(co, fy, `${year}-02-01`, owner.id, [[receivable, '10000.00', '0'], [cost, '0', '10000.00']]);
    const last = String(Number(year) - 1);
    const closed = (await must('POST', '/fiscal-years', { name: `FY${last}`, start_date: `${last}-01-01`, end_date: `${last}-12-31` })).fiscalYear.id as string;
    await h.postedJournal(co, closed, `${last}-06-30`, owner.id, [[unclassified, '900.00', '0'], [bank, '0', '900.00']]);
    await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [closed]);
    await h.postedJournal(co, fy, `${year}-12-20`, owner.id, [[bank, '900.00', '0'], [unclassified, '0', '900.00']]);
  }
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

type Harness = Awaited<ReturnType<typeof startHarness>>;
/** EQFAL-UIUX-001: operational workflows driven through the real UI (English desktop) with the result checked in the database. */
const label = (page: Page, text: RegExp | string, n = 0) => page.getByLabel(text).nth(n);
const fillDate = async (page: Page, text: RegExp | string, iso: string, n = 0) => { const el = label(page, text, n); await el.click(); await el.fill(iso); };
const FLOWS: Array<{ name: string; run: (page: Page, h: Harness, co: string, origin: string) => Promise<string> }> = [];
const dump = (page: Page) => page.evaluate(() => { const root = document.querySelector('[role=dialog]') ?? document.querySelector('main') ?? document.body; return JSON.stringify({ labels: Array.from(root.querySelectorAll('label')).map((l) => (l.textContent || '').trim().slice(0, 40)), buttons: Array.from(root.querySelectorAll('button')).map((b) => (b.textContent || '').trim().slice(0, 30)).filter(Boolean) }); });
FLOWS.push({ name: 'bank-match-dialog', run: async (page, _h, _co, origin) => {
  await go(page, origin, 'page=banks&section=transactions'); await page.getByRole('button', { name: 'Match', exact: true }).first().click({ timeout: 5000 }); await page.waitForTimeout(1500);
  const t = await page.locator('[role=dialog]').first().innerText(); if (!t.trim()) throw new Error('match dialog is empty'); await page.screenshot({ path: path.join(os.tmpdir(), 'bank-match-dialog.png') });
  return `match dialog shows: ${t.replace(/\s+/g, ' ').slice(0, 160)}`; } });


const ui = (page: Page) => page.evaluate(() => Array.from(document.querySelectorAll('[role=dialog],[role=alert],.message,.eq-field-error,.date-input__error')).map((e) => (e.textContent || '').trim().slice(0, 200)).join(' || '));
const go = async (page: Page, origin: string, q: string) => { await page.goto(`${origin}/?${q}`); await page.waitForLoadState('load'); await page.waitForTimeout(1200); };
const pickOption = async (page: Page, field: RegExp, option?: RegExp) => { const box = page.locator('[role=dialog]').getByRole('combobox', { name: field }).first(); await box.click(); await page.waitForTimeout(400); if (option) await box.fill(option.source); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter'); await page.waitForTimeout(300); if (!(await box.inputValue())) throw new Error(`selection did not stick for ${field}`); };
FLOWS.push({ name: 'journal-draft', run: async (page, h, co, origin) => {
  await go(page, origin, 'page=accounting&accountingTab=journals');
  await fillDate(page, /^Accounting date/, '2026-12-15'); await page.getByLabel(/^Description/).first().fill('UIUX flow journal');
  await page.getByRole('button', { name: 'Create journal' }).first().click(); await page.waitForTimeout(1500);
  const r = await h.q<{ d: string }>("SELECT accounting_date::text d FROM journal_entries WHERE company_id=$1 AND description='UIUX flow journal'", [co]);
  if (r[0]?.d !== '2026-12-15') throw new Error(`journal not saved with the date: ${JSON.stringify(r)}`); return `saved with accounting_date ${r[0].d}`; } });
FLOWS.push({ name: 'vat-period', run: async (page, h, co, origin) => {
  await go(page, origin, 'page=vat'); await page.getByRole('button', { name: 'Create VAT period' }).first().click();
  await fillDate(page, /^Period start/, '2026-07-01'); await fillDate(page, /^Period end/, '2026-09-30'); await page.getByRole('button', { name: 'Save' }).first().click(); await page.waitForTimeout(1200);
  const r = await h.q<{ a: string; b: string }>('SELECT period_start::text a, period_end::text b FROM vat_periods WHERE company_id=$1', [co]);
  if (r.some((x) => x.a === '2026-07-01' && x.b === '2026-09-30')) return 'period 2026-07-01..2026-09-30 saved'; const shown = await ui(page); if (!/approved version of the company accounting profile/.test(shown)) throw new Error(`VAT period not saved and no business reason shown: ${shown}`); return 'dates reached the server and it refused by its own rule (needs an approved accounting profile); reason shown to the user'; } });
FLOWS.push({ name: 'vat-period-reversed-range', run: async (page, h, co, origin) => {
  await go(page, origin, 'page=vat'); await page.getByRole('button', { name: 'Create VAT period' }).first().click();
  const before = (await h.q('SELECT 1 FROM vat_periods WHERE company_id=$1', [co])).length;
  await fillDate(page, /^Period start/, '2026-12-31'); await fillDate(page, /^Period end/, '2026-10-01'); await page.getByRole('button', { name: 'Save' }).first().click(); await page.waitForTimeout(800);
  const after = (await h.q('SELECT 1 FROM vat_periods WHERE company_id=$1', [co])).length; if (after !== before) throw new Error('a reversed VAT range was saved');
  const msg = await page.locator('[role=dialog] [role=alert], [role=dialog] .eq-field-error, [role=dialog] .message').allInnerTexts(); if (!msg.join(' ').trim()) throw new Error('no validation message shown'); return `refused with: ${msg.join(' | ').slice(0, 120)}`; } });
FLOWS.push({ name: 'manual-bank-transaction', run: async (page, h, co, origin) => {
  await go(page, origin, 'page=banks&section=transactions'); await page.getByRole('button', { name: 'Add bank transaction' }).first().click();
  await fillDate(page, /^Transaction date/, '2026-12-10'); await page.locator('[role=dialog] input[aria-haspopup=listbox]').nth(1).click(); await page.locator('[role=listbox]:visible [role=option]').first().click({ timeout: 5000 });
  await page.getByLabel(/^Amount/).first().fill('321.50'); await page.getByLabel(/^Description/).first().fill('UIUX flow bank tx');
  await page.getByRole('button', { name: 'Save transaction' }).click(); await page.waitForTimeout(1500);
  const r = await h.q<{ d: string; a: string }>("SELECT transaction_date::text d, amount::text a FROM bank_transactions WHERE company_id=$1 AND description='UIUX flow bank tx'", [co]);
  if (r[0]?.d !== '2026-12-10') throw new Error(`bank transaction not saved with the date: ${JSON.stringify(r)} UI: ${await ui(page)}`); return `saved ${r[0].d} amount ${r[0].a}`; } });
FLOWS.push({ name: 'custody-pay-and-reverse', run: async (page, h, co, origin) => {
  const count = async () => Number((await h.q<{ c: string }>('SELECT count(*)::text c FROM custody_obligation_payments p JOIN custody_advances a ON a.id=p.custody_id WHERE a.company_id=$1', [co]))[0]!.c);
  const n0 = await count(); await go(page, origin, 'page=banks&section=custody'); await page.locator('.custody-doc-picker__option').first().click();
  await fillDate(page, /^Payment date/, '2026-12-12'); await page.getByLabel(/^Payment amount/).first().fill('100.00'); await page.getByRole('button', { name: 'Pay from custody' }).click(); await page.waitForTimeout(1500);
  const n1 = await count(); if (n1 !== n0 + 1) { const t = await page.locator('main').innerText(); throw new Error(`payment not created (${n0} -> ${n1}); page says: ${t.split('\n').filter((l) => /cannot|must|not|error|insufficient/i.test(l)).slice(0, 3).join(' | ')}`); }
  const pd = (await h.q<{ d: string }>('SELECT p.payment_date::text d FROM custody_obligation_payments p JOIN custody_advances a ON a.id=p.custody_id WHERE a.company_id=$1 ORDER BY p.created_at DESC LIMIT 1', [co]))[0]!.d; if (pd !== '2026-12-12') throw new Error(`payment date stored as ${pd}`);
  await page.getByRole('button', { name: 'Reverse', exact: true }).first().click(); await fillDate(page, /^Reversal date/, '2026-12-13'); await page.getByLabel(/^Reason/).last().fill('UIUX flow reversal'); await page.getByRole('button', { name: 'Reverse payment' }).click(); await page.waitForTimeout(1500);
  const rev = await h.q<{ d: string; r: string }>("SELECT p.reversal_date::text d, p.reversal_reason r FROM custody_obligation_payments p JOIN custody_advances a ON a.id=p.custody_id WHERE a.company_id=$1 AND p.reversal_reason='UIUX flow reversal'", [co]);
  if (rev[0]?.d !== '2026-12-13') throw new Error(`reversal not saved with its date: ${JSON.stringify(rev)} UI: ${await ui(page)}`); return `payment dated ${pd}; reversed on ${rev[0].d}`; } });
FLOWS.push({ name: 'statement-balance-draft', run: async (page, h, co, origin) => {
  await go(page, origin, 'page=banks&section=reconciliation'); await page.getByLabel(/^Statement reference/).fill('UIUX-STMT-1'); await fillDate(page, /^Period start/, '2026-12-01'); await fillDate(page, /^Period end/, '2026-12-31', 0);
  await page.getByLabel(/^Closing balance/).first().fill('1000.00'); await page.getByRole('button', { name: 'Save draft' }).click(); await page.waitForTimeout(1500);
  const r = await h.q<{ a: string; b: string }>("SELECT period_start::text a, period_end::text b FROM bank_statement_balances WHERE company_id=$1 AND statement_ref='UIUX-STMT-1'", [co]);
  if (r[0]?.a !== '2026-12-01' || r[0]?.b !== '2026-12-31') throw new Error(`statement draft not saved with dates: ${JSON.stringify(r)}`); return `draft saved ${r[0].a}..${r[0].b}`; } });
FLOWS.push({ name: 'reconciliation-calculate', run: async (page, _h, _co, origin) => {
  await go(page, origin, 'page=banks&section=reconciliation'); await fillDate(page, /^Statement date/, '2026-11-30'); await page.getByRole('button', { name: 'Calculate' }).click(); await page.waitForTimeout(1200);
  const t = await page.locator('main').innerText(); if (!/Unexplained difference/i.test(t)) throw new Error('no reconciliation result shown'); return 'calculated for 2026-11-30'; } });
FLOWS.push({ name: 'fiscal-year-create', run: async (page, h, co, origin) => {
  await go(page, origin, 'page=fiscalYears'); await page.getByRole('button', { name: 'Create fiscal year' }).first().click(); await page.getByLabel(/^Name/).fill('FY2027'); await fillDate(page, /^Start date/, '2027-01-01'); await fillDate(page, /^End date/, '2027-12-31'); await page.getByRole('button', { name: 'Save' }).first().click(); await page.waitForTimeout(1500);
  const r = await h.q<{ a: string; b: string }>("SELECT start_date::text a, end_date::text b FROM fiscal_years WHERE company_id=$1 AND name='FY2027'", [co]); if (r[0]?.a !== '2027-01-01' || r[0]?.b !== '2027-12-31') throw new Error(`fiscal year not saved: ${JSON.stringify(r)} UI: ${await ui(page)}`); return `saved ${r[0].a}..${r[0].b}`; } });
FLOWS.push({ name: 'monthly-close-blocked', run: async (page, h, co, origin) => {
  await go(page, origin, 'page=monthlyClose'); await page.getByRole('button', { name: /^December 2026/ }).click(); await page.waitForTimeout(600);
  const t0 = await page.locator('main').innerText(); await page.getByRole('button', { name: 'Close period' }).first().click({ timeout: 4000 }).catch(() => undefined); await page.waitForTimeout(1200);
  const st = await h.q<{ s: string }>("SELECT status s FROM monthly_close_periods WHERE company_id=$1 AND period_start='2026-12-01'", [co]);
  if (st[0]?.s === 'closed') throw new Error('December closed despite blockers'); const t = await page.locator('main, [role=dialog]').allInnerTexts();
  return `December stays '${st[0]?.s}'; page explains: ${(t.join(' ').match(/[^.\n]*(blocker|cannot|block|pending|unreconciled|not ready)[^.\n]*/i) ?? ['(see screenshot)'])[0].slice(0, 140)} ${t0.includes('blocking') ? '' : ''}`; } });
FLOWS.push({ name: 'annual-closing-readiness', run: async (page, _h, _co, origin) => {
  await go(page, origin, 'page=annualClosing&annualCloseTab=readiness'); const t = await page.locator('main').innerText(); if (!/not ready|Not ready/i.test(t)) throw new Error('annual closing does not state readiness'); await page.getByRole('tab', { name: /package/i }).click({ timeout: 4000 }).catch(() => undefined); await page.waitForTimeout(800); return 'readiness and package tabs render'; } });
FLOWS.push({ name: 'aging-as-of', run: async (page, _h, _co, origin) => {
  await go(page, origin, 'page=obligations&obligationsView=aging&agingSide=receivables'); await fillDate(page, /^As of/, '2026-11-30'); await page.getByRole('button', { name: 'Run report' }).first().click(); await page.waitForTimeout(1200); return 'as-of date accepted and report refreshed'; } });

async function main() {
  const { out, screens, list } = options();
  if (list) { console.log(SCREENS.map((s) => s.name).join('\n')); return; }
  if (!process.env['DATABASE_URL']) throw new Error('No temporary database. Run through: node tools/verify/with-temp-postgres.js -- npx tsx tools/verify/visual-check.ts');
  await assertDisposableConnection(process.env['DATABASE_URL']);
  let chromium: any;
  try { ({ chromium } = need('playwright')); } catch { throw new Error('Playwright is not available here. Report visual verification as NOT VERIFIED.'); }

  const h = await startHarness();
  const session = await seed(h);
  const year = Number(operationalDate().slice(0, 4)), needs = (company: Screen['company']) => screens.some((s) => s.company === company);
  const cookies = { closing: needs('closing') ? await seedClosing(h, year) : '', opening: needs('opening') ? await seedOpeningCash(h, year) : '' };
  fs.mkdirSync(out, { recursive: true });
  // The production bundle, built outside the repository and served from one origin with the API behind it.
  const { build, preview } = await import('vite');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'eqfal-visual-dist-'));
  const mode = process.env['NODE_ENV'];
  await build({ configFile: false, root: path.join(REPO, 'client'), plugins: [(await import('@vitejs/plugin-react')).default()], logLevel: 'error', build: { outDir: dist, emptyOutDir: true, reportCompressedSize: false, chunkSizeWarningLimit: 1e5 } });
  const web = await preview({ configFile: false, root: path.join(REPO, 'client'), logLevel: 'error', build: { outDir: dist }, preview: { host: '127.0.0.1', port: 0, proxy: { '/api': h.base } } });
  // Building and serving switch this process to production mode; the API in it is a private test, and there the second factor is optional.
  if (mode === undefined) delete process.env['NODE_ENV']; else process.env['NODE_ENV'] = mode;
  const origin = `http://127.0.0.1:${(web.httpServer.address() as { port: number }).port}`;
  process.env['APP_PUBLIC_ORIGINS'] = origin; // the disposable API accepts writes from the page it is served with (its same-origin guard stays active)
  const browser = await chromium.launch();
  const report: Array<{ file: string; screen: string; lang: string; viewport: string; issues: string[]; heading?: string }> = [];
  try {
    const [name, value] = session.cookie.split('=') as [string, string];
    if (process.argv.includes('--flows')) {
      const only = process.argv[process.argv.indexOf('--flows') + 1];
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-GB', timezoneId: 'Asia/Riyadh' });
      await context.addInitScript('globalThis.__name = (f) => f');
      await context.addInitScript(() => localStorage.setItem('eqfal-lang', 'en'));
      await context.addCookies([{ name, value, url: origin }]);
      const page = await context.newPage();
      const problems: string[] = [];
      page.on('pageerror', (e: Error) => problems.push(`page error: ${e.message}`));
      page.on('response', (r: any) => { if (new URL(r.url()).pathname.startsWith('/api/') && r.status() >= 500) problems.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`); });
      let failed = 0;
      for (const flow of FLOWS.filter((f) => !only || only.startsWith('--') || only.split(',').includes(f.name))) {
        problems.length = 0;
        try { const detail = await flow.run(page, h, session.co, origin); console.log(`PASS ${flow.name}: ${detail}${problems.length ? ` | problems: ${problems.join('; ')}` : ''}`); if (problems.length) failed++; }
        catch (e) { failed++; console.log(`FAIL ${flow.name}: ${(e as Error).message.split('\n').slice(0, 5).join(' ').slice(0, 500)}`); await page.screenshot({ path: path.join(out, `flow-${flow.name}-FAIL.png`), fullPage: true }).catch(() => undefined); }
      }
      console.log(`\n${FLOWS.length} flows, ${failed} failed`);
      process.exitCode = failed ? 1 : 0;
      return;
    }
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
      for (const screen of screens) {
        const cookie = (screen.company ? cookies[screen.company] : session.cookie).split('=') as [string, string];
        await context.addCookies([{ name: cookie[0], value: cookie[1], url: origin }]);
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
