/** Synthetic data for the closing screens of visual-check.ts (EQFAL-REMEDIATION-001 PR-3), entered through the real API. */
import type { startHarness } from '../../server/test/helpers/http-pg';
import { reply as ok, vatCompany } from '../../server/test/helpers/vat-company';

type Harness = Awaited<ReturnType<typeof startHarness>>;

/** A VAT company with every closing finding: VAT to correct, not posted and posted in another period; a missing tax period; months to revalidate; payroll not posted; a sub-ledger difference. */
export async function seedClosing(h: Harness, year: number): Promise<string> {
  const co = await vatCompany(h, 'closing', { year, liveFrom: `${year - 1}-01-01`, registeredFrom: `${year - 1}-10-01` }), { a, y } = co, user = await co.workAs('finance_manager');
  await h.q("UPDATE companies SET name='Synthetic Closing Company', name_ar='شركة الإقفال التجريبية للمقاولات' WHERE id=$1", [co.id]);
  await h.q("UPDATE users SET display_name='مدير مالي تجريبي' WHERE id=$1", [user.id]);
  const names: Array<[string, string, string]> = [[a.bank, 'البنك - الحساب الجاري', 'Bank - current account'], [a.custody, 'العهد النقدية', 'Staff cash custody'], [a.ar, 'ذمم العملاء المدينة', 'Trade receivables'], [a.ap, 'ذمم الموردين الدائنة', 'Trade payables'],
    [a.vatIn, 'ضريبة القيمة المضافة - المدخلات', 'VAT input'], [a.vatOut, 'ضريبة القيمة المضافة - المخرجات', 'VAT output'], [a.vatPay, 'تسوية ضريبة القيمة المضافة', 'VAT settlement'], [a.capital, 'رأس المال', 'Capital'], [a.retained, 'الأرباح المبقاة', 'Retained earnings'],
    [a.revenue, 'إيرادات العقود', 'Contract revenue'], [a.expense, 'مصروفات الصيانة والتشغيل', 'Maintenance and operating expenses'], [a.equipment, 'الآلات والمعدات', 'Machinery and equipment']];
  for (const [id, ar, en] of names) await h.q('UPDATE accounts SET name=$2,name_ar=$3,name_en=$2 WHERE id=$1', [id, en, ar]);
  await h.q("UPDATE counterparties SET name='مؤسسة المورد التجريبي للمعدات الصناعية' WHERE id=$1", [co.supplier]);
  const prior = await h.fiscalYear(co.id, `FY${year - 1}`, `${year - 1}-01-01`, `${year - 1}-12-31`);
  await co.journal(`${year - 1}-05-01`, [[a.custody, '1000.00', '0'], [a.capital, '0', '1000.00']]);
  const amend = async (doc: string, date: string, net: string, vat: string) => {
    const version = (await h.q<{ version: number }>('SELECT version FROM document_vat_reviews WHERE document_id=$1', [doc]))[0]!.version;
    ok(await co.req('PUT', `/documents/${doc}/vat-review`, { tax_date: date, treatment: 'standard', taxable_amount: net, vat_amount: vat, review_status: 'reviewed', recoverability_status: 'fully_recoverable', recoverable_vat_amount: vat, recoverability_reason: null, version }), 200);
  };
  const rename = (doc: string, name: string) => h.q('UPDATE documents SET original_filename=$2 WHERE id=$1', [doc, name]);
  const old = await co.purchase(400, `${year - 1}-12-15`); await rename(old.id, 'INV-0987-Generator-Maintenance.pdf'); await amend(old.id, `${year - 1}-12-15`, '410.00', '50.00');
  await h.q("UPDATE fiscal_years SET status='closed' WHERE id=$1", [prior]);

  // January to March are closed before the opening entry of the year, then January is reopened for it.
  ok(await co.fileVat(y('01-01'), y('03-31')), 200); ok(await co.fileVat(y('04-01'), y('06-30')), 200);
  for (const m of ['01-01', '02-01', '03-01']) ok(await co.closeMonth(y(m)), 200);
  ok(await co.req('POST', `/monthly-close-periods/${await co.month(y('01-01'))}/reopen`, { reason: 'ترحيل القيد الافتتاحي - opening entry' }), 200);
  ok(await co.req('POST', `/fiscal-years/${prior}/carryforward`, { retained_earnings_account_id: a.retained }));
  ok(await co.req('POST', `/opening-balances/${co.fy}/submit-review`, {}), 200); ok(await co.req('POST', `/opening-balances/${co.fy}/approve`, {}), 200);

  // Third quarter: an open tax period with one item of each kind.
  ok(await co.vatPeriod(y('07-01'), y('09-30')));
  const wrong = await co.purchase(200, y('08-10')); await rename(wrong.id, 'INV-1042-Site-Equipment-Rental-and-Delivery.pdf'); await amend(wrong.id, y('08-10'), '210.00', '20.00');
  const fixed = await co.purchase(600, y('08-12')); await rename(fixed.id, 'INV-1043-Vehicle-Maintenance.pdf'); await amend(fixed.id, y('08-12'), '610.00', '80.00');
  ok(await co.correct(await co.difference(fixed.id), y('08-31'), a.expense, { reason: 'فاتورة المورد تظهر ضريبة أقل - supplier invoice shows less VAT' }));
  const waiting = await co.doc('purchase', '1150.00', y('09-05'), 'INV-1051-Office-Supplies.pdf'); ok(await co.review(waiting, y('09-05'), '1000.00', '150.00', 'fully_recoverable', '150.00'), 200);
  const late = await co.doc('purchase', '575.00', y('10-02'), 'INV-1060-Consulting.pdf'); ok(await co.review(late, y('09-28'), '500.00', '75.00', 'fully_recoverable', '75.00'), 200);
  await co.recognise(late, '575.00', y('10-02'), [[a.expense, '500.00', '0'], [a.vatIn, '75.00', '0'], [a.ap, '0', '575.00']]);

  await co.month(y('08-01')); await co.month(y('09-01')); await co.month(y('10-01'));

  // Payroll: a cancelled run, an approved one that is not posted; and an entry on receivables that no obligation explains.
  const employee = await co.payrollSetup(y('01-01')); await h.q("UPDATE employees SET display_name='موظف تجريبي' WHERE id=$1", [employee]);
  const cancelled = await co.payrollDraft(y('10-01'), employee); ok(await co.payrollLifecycle(cancelled, 'cancel'), 200);
  ok(await co.payrollApprove(await co.payrollDraft(y('11-01'), employee)), 200);
  await co.sale(300, y('11-10')); await co.journal(y('11-15'), [[a.ar, '1250.00', '0'], [a.revenue, '0', '1250.00']]);

  // Batch C: a purchase draft with a fixed asset, reverse charge and import VAT.
  const c = await h.db.connect();
  try {
    await c.query('BEGIN'); await c.query("SET LOCAL eqfal.asset_policy_sync='on'"); await c.query("UPDATE asset_categories SET asset_account_id=$2 WHERE company_id=$1 AND code='computers_it'", [co.id, a.equipment]); await c.query('COMMIT');
  } finally { c.release(); }
  const category = (await h.q<{ id: string }>("SELECT id FROM asset_categories WHERE company_id=$1 AND code='computers_it'", [co.id]))[0]!.id;
  ok(await co.req('POST', '/invoices', { direction: 'purchase', counterparty_id: co.supplier, issue_date: y('12-05'), tax_point_date: y('12-05'), external_reference: 'INV-7781', lines: [
    { description: 'خادم بيانات - Server', quantity: '1', unit_price: '18500.00', vat_rate: '15', vat_treatment: 'standard', vat_recoverability: 'fully_recoverable', asset_category_id: category },
    { description: 'خدمة سحابية من مورد أجنبي - Cloud service', quantity: '12', unit_price: '750.00', vat_rate: '15', vat_treatment: 'reverse_charge', vat_recoverability: 'partially_recoverable', vat_recoverable_percent: '60', account_id: a.expense },
    { description: 'ضريبة استيراد - Import VAT', quantity: '1', unit_price: '0', vat_rate: '15', vat_treatment: 'import', vat_base_amount: '10500.00', vat_recoverability: 'fully_recoverable' }] }));
  return user.client.cookie!;
}

/** A company whose opening balance is in review and contains cash on hand to count. */
export async function seedOpeningCash(h: Harness, year: number): Promise<string> {
  const co = await vatCompany(h, 'opening', { year, profile: false, mapVat: false }), { a } = co;
  await h.q("UPDATE companies SET name='Synthetic Opening Company', name_ar='شركة الأرصدة الافتتاحية التجريبية' WHERE id=$1", [co.id]);
  const safe = await co.account('SAFE', 'asset', 'current_asset'); await h.q("UPDATE accounts SET cash_role='cash',name_ar='صندوق النقدية',name_en='Cash on hand' WHERE id=$1", [safe]); await h.q("UPDATE accounts SET name_ar='رأس المال',name_en='Capital' WHERE id=$1", [a.capital]);
  for (const item of [{ category: 'cash_on_hand', account_id: safe, balance_side: 'debit' }, { category: 'equity', account_id: a.capital, balance_side: 'credit' }]) ok(await co.req('POST', `/opening-balances/${co.fy}/items`, { ...item, amount: '5000.00', source_type: 'original_document', source_reference: 'CASH-COUNT-01', confidence: 'high' }));
  ok(await co.req('POST', `/opening-balances/${co.fy}/submit-review`, {}), 200);
  return co.owner.client.cookie!;
}
