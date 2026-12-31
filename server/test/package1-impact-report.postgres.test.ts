import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildImpactReport, formatImpactReport, readOnly } from '../../tools/verify/package1-impact-report';
import { startHarness } from './helpers/http-pg';

// EQFAL-REMEDIATION-001: the read-only impact report finds each kind of record the later changes will affect, ignores correct ones, and cannot write.
// Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('package 1 impact report (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>; let pool: Pool;
  beforeAll(async () => { h = await startHarness(); pool = new Pool({ connectionString: process.env['DATABASE_URL'], max: 2 }); });
  afterAll(async () => { await pool.end(); h.close(); });
  type Line = [string, string, string, string?];

  async function setup(label: string) {
    const owner = await h.user(`${label}-own`); const id = await h.company(label, owner.id);
    const fy = await h.fiscalYear(id, 'FY25', '2025-01-01', '2025-12-31');
    const one = async (sql: string, p: unknown[]) => (await h.q<{ id: string }>(`${sql} RETURNING id`, p))[0]!.id;
    const profile = (frequency = 'quarterly', registeredFrom = '2025-01-01') => h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency)
       VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01','registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW(),'300000000000003',$3,$4)`, [id, owner.id, registeredFrom, frequency]);
    const a = {
      bank: await h.account(id, 'BANK', 'asset', 'current_asset'), vatIn: await h.account(id, 'VATIN', 'asset', 'current_asset'), vatOut: await h.account(id, 'VATOUT', 'liability', 'current_liability'), ap: await h.account(id, 'AP', 'liability', 'current_liability'),
      expense: await h.account(id, 'EXP', 'expense', 'operating_expense'), revenue: await h.account(id, 'REV', 'revenue', 'revenue'), capital: await h.account(id, 'CAP', 'equity', 'equity'), equipment: await h.account(id, 'FA', 'asset', 'non_current_asset'), depreciation: await h.account(id, 'ACC', 'asset', 'non_current_asset'),
    };
    await h.q("UPDATE accounts SET cash_role=CASE WHEN id=$2 THEN 'cash' ELSE cash_role END,cash_flow_category=CASE WHEN id=$2 THEN cash_flow_category WHEN id=$3 THEN 'financing' WHEN id=$4 THEN 'investing' ELSE 'operating' END WHERE company_id=$1", [id, a.bank, a.capital, a.equipment]);
    const supplier = await one("INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,'S','supplier',$2)", [id, owner.id]);
    const post = (date: string, lines: Line[], extra: Parameters<typeof h.postedJournal>[5] = {}, year = fy) => h.postedJournal(id, year, date, owner.id, lines, extra);
    const document = (date: string | null, total: string, status = 'approved') => one("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,'d.pdf','application/pdf',10,$3,$4,$5,'purchase',$6,$7,$8)", [id, owner.id, `k-${randomUUID()}`, randomUUID().replace(/-/g, '').padEnd(64, '0'), status, date, total, supplier]);
    const review = (doc: string, date: string, vat: string, recoverable: string) => one("INSERT INTO document_vat_reviews(company_id,document_id,review_status,tax_date,treatment,taxable_amount,vat_amount,recoverability_status,recoverable_vat_amount,recoverability_reason,reviewed_by_user_id,reviewed_at) VALUES($1,$2,'reviewed',$3,'standard',1000,$4,$5,$6,$7,$8,NOW())",
      [id, doc, date, vat, recoverable === vat ? 'fully_recoverable' : 'non_recoverable', recoverable, recoverable === vat ? null : 'Not allowed', owner.id]);
    /** A confirmed payable for the document, with its recognition posted on the given lines. */
    const recognise = async (doc: string, date: string, total: string, lines: Line[]) => {
      const obligation = await one("INSERT INTO obligations(company_id,direction,counterparty_id,document_id,source_type,original_amount,recognized_on,verification_status,created_by_user_id) VALUES($1,'payable',$2,$3,'document',$4,$5,'confirmed',$6)", [id, supplier, doc, total, date, owner.id]);
      await post(date, lines, { source_type: 'obligation', source_id: obligation });
      return obligation;
    };
    return { id, owner, fy, a, one, profile, post, document, review, recognise };
  }
  const itemsOf = async (companyId: string) => {
    const report = await buildImpactReport(pool, companyId);
    expect(report.companies.map((c) => c.id)).toEqual([companyId]);       // other companies are never read into this report
    const items = report.companies[0]!.items;
    expect(items.filter((i) => i.error)).toEqual([]);
    return { report, rows: Object.fromEntries(items.map((i) => [i.key, i.rows])) };
  };

  it('lists nothing for a company whose records are already correct', async () => {
    const co = await setup('clean'); const { a } = co; await co.profile();
    for (const [key, account] of [['vat_input', a.vatIn], ['vat_output', a.vatOut]]) await h.q('INSERT INTO invoice_account_mappings(company_id,mapping_key,account_id,updated_by_user_id) VALUES($1,$2,$3,$4)', [co.id, key, account, co.owner.id]);
    const doc = await co.document('2025-02-10', '1150.00'); await co.review(doc, '2025-02-10', '150.00', '150.00');
    await co.recognise(doc, '2025-02-10', '1150.00', [[a.expense, '1000.00', '0'], [a.vatIn, '150.00', '0'], [a.ap, '0', '1150.00']]);
    await co.post('2025-01-02', [[a.bank, '5000.00', '0'], [a.capital, '0', '5000.00']]);
    await co.post('2025-04-20', [[a.bank, '150.00', '0'], [a.vatIn, '0', '150.00']]);          // VAT refund: not a manual VAT difference
    for (const [start, end] of [['2025-01-01', '2025-03-31'], ['2025-04-01', '2025-06-30'], ['2025-07-01', '2025-09-30'], ['2025-10-01', '2025-12-31']]) {
      const period = await co.one("INSERT INTO vat_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,$3,$4,'closed')", [co.id, co.fy, start, end]);
      await h.q("INSERT INTO vat_returns(company_id,vat_period_id,status,snapshot_json,approved_by_user_id,approved_at,filed_by_user_id,filed_at,filing_reference) VALUES($1,$2,'filed','{}'::jsonb,$3,NOW(),$3,NOW(),'R')", [co.id, period, co.owner.id]);
    }
    const { rows } = await itemsOf(co.id);
    expect(Object.entries(rows).filter(([, r]) => r.length)).toEqual([]);
    expect(Object.keys(rows)).toHaveLength(16);
  });

  it('finds every kind of affected record', async () => {
    const co = await setup('dirty'); const { a } = co; await co.profile('quarterly', '2025-02-15');
    // VAT: posted before review; gross VAT claimed on a non-recoverable document; a manual journal on the VAT account.
    const unreviewed = await co.document('2025-03-05', '575.00'); await co.recognise(unreviewed, '2025-03-05', '575.00', [[a.expense, '575.00', '0'], [a.ap, '0', '575.00']]);
    const overclaimed = await co.document('2025-03-06', '1150.00'); await co.review(overclaimed, '2025-03-06', '150.00', '0.00');
    await co.recognise(overclaimed, '2025-03-06', '1150.00', [[a.expense, '1000.00', '0'], [a.vatIn, '150.00', '0'], [a.ap, '0', '1150.00']]);
    const tagged = await co.document('2025-03-07', '1150.00'); await co.review(tagged, '2025-03-07', '150.00', '150.00');
    const tag = await co.one("INSERT INTO obligations(company_id,direction,counterparty_id,document_id,source_type,original_amount,recognized_on,verification_status,created_by_user_id) VALUES($1,'payable',(SELECT counterparty_id FROM documents WHERE id=$2),$2,'document',1150,'2025-03-07','confirmed',$3)", [co.id, tagged, co.owner.id]);
    await co.post('2025-03-07', [[a.vatIn, '150.00', '0', 'VAT_INPUT'], [a.expense, '1000.00', '0'], [a.revenue, '0', '1150.00']], { source_type: 'obligation', source_id: tag });   // the payable went to revenue
    await co.post('2025-03-20', [[a.vatIn, '40.00', '0'], [a.expense, '0', '40.00']]);
    // Settlement posted on the expense instead of the payable.
    const bank = await co.one("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2)", [co.id, co.owner.id]);
    const batch = await co.one("INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4)", [co.id, bank, `k-${randomUUID()}`, co.owner.id]);
    const tx = await co.one("INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,'2025-04-01',-1150,'SAR',1,$4,'strong')", [co.id, bank, batch, `fp-${randomUUID()}`]);
    await h.q("INSERT INTO bank_transaction_matches(company_id,bank_transaction_id,document_id,match_type,matched_by_user_id) VALUES($1,$2,$3,'document',$4)", [co.id, tx, overclaimed, co.owner.id]);
    const settlement = await co.one('INSERT INTO document_settlements(company_id,document_id,bank_transaction_id,amount,created_by_user_id) VALUES($1,$2,$3,1150,$4)', [co.id, overclaimed, tx, co.owner.id]);
    await co.post('2025-04-01', [[a.expense, '1150.00', '0'], [a.bank, '0', '1150.00']], { source_type: 'document_settlement', source_id: settlement });
    // Assets: cost including recoverable VAT; a disposal whose journal removed only part of the cost.
    const category = (await h.q<{ id: string }>("SELECT id FROM asset_categories WHERE company_id=$1 AND code='vehicles'", [co.id]))[0]!.id;
    await h.q(`BEGIN; SET LOCAL eqfal.asset_policy_sync='on'; UPDATE asset_categories SET asset_account_id='${a.equipment}',accumulated_depreciation_account_id='${a.depreciation}',depreciation_expense_account_id='${a.expense}' WHERE id='${category}'; COMMIT`);
    const asset = (doc: string | null, cost: string) => co.one("INSERT INTO fixed_assets(company_id,asset_category_id,name,source_type,source_document_id,manual_reason,source_reference,acquisition_cost,acquisition_date,placed_in_service_date,created_by) VALUES($1,$2,'Car',$3,$4,$5,$5,$6,'2025-03-07','2025-03-07',$7)", [co.id, category, doc ? 'document' : 'manual_opening', doc, doc ? null : 'fixture', cost, co.owner.id]);
    await asset(tagged, '1150.00');
    const sold = await asset(null, '12000.00');
    const disposal = await co.one("INSERT INTO asset_disposals(company_id,asset_id,disposal_type,disposal_date,disposal_proceeds,reason,nbv_at_disposal,calculated_gain_loss,created_by) VALUES($1,$2,'scrap_write_off','2025-06-30',0,'x',9000,-9000,$3)", [co.id, sold, co.owner.id]);
    await co.post('2025-06-30', [[a.expense, '9000.00', '0'], [a.equipment, '0', '9000.00']], { source_type: 'asset_disposal', source_id: disposal });
    // A mixed cash journal: loan-like capital receipt together with an operating payment.
    const mixed = await co.post('2025-07-10', [[a.bank, '900.00', '0'], [a.expense, '100.00', '0'], [a.capital, '0', '1000.00']]);
    // An account nobody classified, paid from the bank.
    const unclassified = await h.account(co.id, 'ODD', 'asset', 'current_asset');
    const odd = await co.post('2025-07-11', [[unclassified, '30.00', '0'], [a.bank, '0', '30.00']]);
    // Payroll, open operations, a next-year month closed before carry-forward.
    await h.q("INSERT INTO payroll_drafts(company_id,period_month,created_by) VALUES($1,'2025-05-01',$2)", [co.id, co.owner.id]);
    await co.document(null, '10.00', 'needs_review');
    const next = await h.fiscalYear(co.id, 'FY26', '2026-01-01', '2026-12-31');
    await h.q("INSERT INTO monthly_close_periods(company_id,fiscal_year_id,period_start,period_end,status) VALUES($1,$2,'2026-01-01','2026-01-31','closed')", [co.id, next]);

    const before = await h.q('SELECT (SELECT COUNT(*) FROM journal_entries WHERE company_id=$1) j,(SELECT COUNT(*) FROM audit_log WHERE company_id=$1) a,(SELECT COUNT(*) FROM documents WHERE company_id=$1) d', [co.id]);
    const { report, rows } = await itemsOf(co.id);
    expect(await h.q('SELECT (SELECT COUNT(*) FROM journal_entries WHERE company_id=$1) j,(SELECT COUNT(*) FROM audit_log WHERE company_id=$1) a,(SELECT COUNT(*) FROM documents WHERE company_id=$1) d', [co.id])).toEqual(before);

    expect(rows.months_closed_before_carryforward).toEqual([{ 'بداية الشهر': '2026-01-01', 'السنة': 'FY26' }]);
    expect(rows.disposals).toMatchObject([{ 'التكلفة': '12000.00', 'ما خرج من حساب الأصل': '9000.00', 'مجمع الإهلاك': '3000.00', 'ما خرج من المجمع': '0' }]);
    expect(rows.gross_cost_assets).toMatchObject([{ 'التكلفة في السجل': '1150.00', 'الضريبة القابلة للخصم': '150.00', 'التكلفة الصافية': '1000.00' }]);
    expect(rows.recognition_control_account).toMatchObject([{ 'المبلغ': '1150.00', 'ما وصل حساب الذمة': '0' }]);
    expect(rows.settlement_control_account).toMatchObject([{ 'المبلغ': '1150.00', 'الحساب المستخدم': 'EXP' }]);
    expect(rows.vat_accounts_unmapped).toHaveLength(2);
    expect(rows.vat_document_differences).toMatchObject([{ 'المتوقع': '0.00', 'المرحّل': '150.00', 'الفرق': '-150.00', 'المعرّف': overclaimed }]);
    expect(rows.recognised_before_review).toMatchObject([{ 'المعرّف': unreviewed }]);
    expect(rows.manual_vat_journals).toMatchObject([{ 'الحساب': 'VATIN', 'مدين': '40.00' }]);
    expect(rows.vat_periods_missing!.slice(0, 2)).toMatchObject([{ 'الشهر': '2025-02-01', 'الناقص': 'لا توجد فترة' }, { 'الشهر': '2025-03-01' }]);
    expect(rows.partial_vat_periods).toEqual([{ 'الحالة': 'تسجيل', 'التاريخ': '2025-02-15' }]);
    expect(rows.payroll_not_posted).toMatchObject([{ 'الشهر': '2025-05-01', 'الحالة': 'مسودة', 'حالة السنة': 'open' }]);
    expect(rows.incomplete_operations).toMatchObject([{ 'النوع': 'مستند بلا تاريخ' }]);
    expect(rows.cash_flow_blocked).toMatchObject([{ 'السنة': 'FY25', 'السبب': 'قيد نقدي مختلط', 'التاريخ': '2025-07-10', 'القيد': mixed }, { 'السبب': 'حساب غير مصنّف', 'القيد': odd }]);
    expect(rows.unclassified_cash_accounts).toMatchObject([{ 'الحساب': 'ODD', 'النوع': 'asset', 'حالة السنة': 'open', 'الحزمة السنوية': 'لا توجد', 'المصدر': 'قيد يدوي', 'المبلغ (مدين موجب)': '30.00', 'القيد': odd }]);
    expect(formatImpactReport(report)).toContain('مسيرات رواتب غير مرحّلة');
  });

  it('cannot write: PostgreSQL refuses it in the transaction the report runs in', async () => {
    for (const sql of ['CREATE TABLE impact_probe(x int)', "UPDATE companies SET name='x'", 'DELETE FROM documents']) await expect(readOnly(pool, (c) => c.query(sql))).rejects.toMatchObject({ code: '25006' });
  });
});
