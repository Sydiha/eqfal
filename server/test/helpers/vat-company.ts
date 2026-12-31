import { randomUUID } from 'crypto';
import assert from 'assert/strict';
import type { startHarness } from './http-pg';

type Harness = Awaited<ReturnType<typeof startHarness>>;
export type Reply = { status: number; json: any };
export type LedgerLine = [account: string, debit: string, credit: string, memo?: string | null, bankTransaction?: string];
export const reply = (r: Reply, status = 201) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${JSON.stringify(r.json)}`); return r.json; };

/** A company with an approved VAT-registered profile, mapped VAT accounts, one linked bank, custody, and helpers that work through the real routes. */
export async function vatCompany(h: Harness, label: string, options: { year?: number; registeredFrom?: string; frequency?: 'monthly' | 'quarterly'; mapVat?: boolean; profile?: boolean; /** First day of real use; before the year = no opening balance is asked for. */ liveFrom?: string } = {}) {
  const year = options.year ?? 2025, y = (date: string) => `${year}-${date}`;
  const owner = await h.user(`${label}-own`), id = await h.company(label, owner.id); await owner.client.login();
  const holder = await h.user(`${label}-holder`); await h.member(id, holder.id, ['custody.view']);
  let actor = owner.client;
  const req = (method: string, url: string, body?: unknown, headers?: Record<string, string>) => actor.req(method, url, body, headers);
  const fy = await h.fiscalYear(id, `FY${year}`, y('01-01'), y('12-31'));
  const registered = options.registeredFrom ?? y('01-01');
  if (options.profile !== false) {
    await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency)
      VALUES($1,1,'approved','IFRS','SAR','SAR',$5,'registered','zakat_applicable','saudi_gcc_only','not_currently_applicable','no',$3,$2,$2,NOW(),'300000000000003',$3,$4)`, [id, owner.id, registered, options.frequency ?? 'quarterly', options.liveFrom ?? registered]);
  }
  const account = (code: string, type: string, category: string) => h.account(id, code, type, category);
  const a = {
    bank: await account('BANK', 'asset', 'current_asset'), custody: await account('CUST', 'asset', 'current_asset'), ar: await account('AR', 'asset', 'current_asset'), ap: await account('AP', 'liability', 'current_liability'),
    vatIn: await account('VATIN', 'asset', 'current_asset'), vatOut: await account('VATOUT', 'liability', 'current_liability'), vatPay: await account('VATPAY', 'liability', 'current_liability'), capital: await account('CAP', 'equity', 'equity'),
    retained: await account('RE', 'equity', 'equity'), revenue: await account('REV', 'revenue', 'revenue'), expense: await account('EXP', 'expense', 'operating_expense'), equipment: await account('EQUIP', 'asset', 'non_current_asset'),
  };
  await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [a.bank]);
  const bank = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2) RETURNING id", [id, owner.id]))[0]!.id;
  const batch = (await h.q<{ id: string }>("INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id", [id, bank, `k-${randomUUID()}`, owner.id]))[0]!.id;
  await h.q('INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,$4,$5)', [id, bank, a.bank, `${year - 1}-01-01`, owner.id]);
  reply(await req('PUT', '/custody/account-mapping', { account_id: a.custody }), 200);
  const map = (key: string, accountId: string, extra: Record<string, unknown> = {}) => req('PUT', `/invoice-account-mappings/${key}`, { account_id: accountId, ...extra });
  if (options.mapVat !== false) for (const [key, value] of [['vat_output', a.vatOut], ['vat_input', a.vatIn], ['vat_settlement', a.vatPay]] as const) reply(await map(key, value), 200);
  const party = async (name: string, type: string) => (await h.q<{ id: string }>('INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,$2,$3,$4) RETURNING id', [id, name, type, owner.id]))[0]!.id;
  const supplier = await party('Supplier', 'supplier'), customer = await party('Customer', 'customer');

  const doc = async (type: 'sale' | 'purchase' | 'expense', total: string, date: string, name = 'd.pdf') => (await h.q<{ id: string }>(
    "INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,$3,'application/pdf',10,$4,$5,'approved',$6,$7,$8,$9) RETURNING id",
    [id, owner.id, name, `k-${randomUUID()}`, randomUUID().replace(/-/g, '').padEnd(64, '0'), type, date, total, type === 'sale' ? customer : supplier]))[0]!.id;
  const review = (document: string, date: string, taxable: string, vat: string, status?: string, recoverable?: string) => req('PUT', `/documents/${document}/vat-review`, { tax_date: date, treatment: 'standard', taxable_amount: taxable, vat_amount: vat, review_status: 'reviewed',
    ...(status ? { recoverability_status: status, recoverable_vat_amount: recoverable, recoverability_reason: status === 'fully_recoverable' ? null : 'test' } : {}) });
  const yearOf = async (date: string) => (await h.q<{ id: string }>('SELECT id FROM fiscal_years WHERE company_id=$1 AND $2::date BETWEEN start_date AND end_date', [id, date]))[0]!.id;
  /** Creates a draft journal through the routes and tries to post it; returns the posting reply. */
  const tryJournal = async (date: string, lines: LedgerLine[], extra: Record<string, unknown> = {}): Promise<Reply & { id: string }> => {
    const j = reply(await req('POST', '/journals', { fiscal_year_id: await yearOf(date), accounting_date: date, description: 'test', ...extra }));
    reply(await req('PUT', `/journals/${j.id}/lines`, { lines: lines.map(([account_id, debit, credit, memo, bank]) => ({ account_id, debit, credit, memo: memo ?? null, ...(bank ? { bank_transaction_id: bank } : {}) })) }, { 'if-match': String(j.version ?? 1) }), 200);
    const posted = await req('POST', `/journals/${j.id}/post`, {});
    return { status: posted.status, json: posted.json, id: j.id };
  };
  /** Replaces the lines of a refused draft and posts it again. */
  const repost = async (journalId: string, lines: LedgerLine[]): Promise<Reply> => {
    const version = (await h.q<{ version: number }>('SELECT version FROM journal_entries WHERE id=$1', [journalId]))[0]!.version;
    reply(await req('PUT', `/journals/${journalId}/lines`, { lines: lines.map(([account_id, debit, credit, memo, bank]) => ({ account_id, debit, credit, memo: memo ?? null, ...(bank ? { bank_transaction_id: bank } : {}) })) }, { 'if-match': String(version) }), 200);
    return req('POST', `/journals/${journalId}/post`, {});
  };
  const journal = async (date: string, lines: LedgerLine[], extra: Record<string, unknown> = {}) => { const r = await tryJournal(date, lines, extra); reply(r, 200); return r.id; };
  const obligation = async (document: string, total: string, date: string, direction: 'payable' | 'receivable' = 'payable') => reply(await req('POST', '/obligations', { direction, counterparty_id: direction === 'payable' ? supplier : customer, document_id: document, original_amount: total, recognized_on: date, verification_status: 'confirmed', source_type: 'document' })).id as string;
  const recognise = async (document: string, total: string, date: string, lines: LedgerLine[], direction: 'payable' | 'receivable' = 'payable') => journal(date, lines, { source_type: 'obligation', source_id: await obligation(document, total, date, direction) });
  /** A reviewed purchase posted the right way. */
  const purchase = async (net: number, date: string, side: 'expense' | 'equipment' = 'expense') => {
    const vat = (net * 0.15).toFixed(2), total = (net * 1.15).toFixed(2), d = await doc('purchase', total, date); reply(await review(d, date, net.toFixed(2), vat, 'fully_recoverable', vat), 200);
    return { id: d, total, journal: await recognise(d, total, date, [[a[side], net.toFixed(2), '0'], [a.vatIn, vat, '0'], [a.ap, '0', total]]) };
  };
  const sale = async (net: number, date: string) => {
    const vat = (net * 0.15).toFixed(2), total = (net * 1.15).toFixed(2), d = await doc('sale', total, date); reply(await review(d, date, net.toFixed(2), vat), 200);
    return { id: d, total, journal: await recognise(d, total, date, [[a.ar, total, '0'], [a.revenue, '0', net.toFixed(2)], [a.vatOut, '0', vat]], 'receivable') };
  };
  let row = 0;
  const bankLine = async (date: string, amount: string) => (await h.q<{ id: string }>("INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR',$6,$7,'strong') RETURNING id", [id, bank, batch, date, amount, ++row, randomUUID()]))[0]!.id;
  const differences = async (start = y('01-01'), end = y('12-31')) => reply(await req('GET', `/vat-ledger-differences?start_date=${start}&end_date=${end}`), 200);
  /** The difference of one item, or undefined when the ledger agrees. */
  const difference = async (subject: string, start?: string, end?: string) => (await differences(start, end)).integrity.unresolved.find((x: any) => x.subject_id === subject);
  const correct = async (item: { subject_type: string; subject_id: string; correction_output: string; correction_input: string }, date: string, offset: string | null, extra: Record<string, unknown> = {}) => req('POST', '/vat-corrections', {
    subject_type: item.subject_type, subject_id: item.subject_id, accounting_date: date, reason: 'test correction', offset_account_id: offset, expected_output: item.correction_output, expected_input: item.correction_input, ...extra });
  const linesOf = (journalId: string) => h.q<{ code: string; debit: string; credit: string; memo: string | null }>('SELECT a.code,l.debit::text,l.credit::text,l.memo FROM journal_lines l JOIN accounts a ON a.id=l.account_id WHERE l.journal_entry_id=$1 ORDER BY l.sequence', [journalId]);
  const vatPeriod = (start: string, end: string, fiscalYear = fy) => req('POST', '/vat-periods', { fiscal_year_id: fiscalYear, period_start: start, period_end: end });
  /** Creates, closes, returns and files one VAT period; the first refused step is returned as it came. */
  const fileVat = async (start: string, end: string, fiscalYear = fy): Promise<Reply> => {
    const period = await vatPeriod(start, end, fiscalYear); if (period.status !== 201) return period;
    const closed = await req('POST', `/vat-periods/${period.json.id}/close`, {}); if (closed.status !== 200) return closed;
    const created = await req('POST', '/vat-returns', { vat_period_id: period.json.id }); if (created.status !== 201) return created;
    const approved = await req('POST', `/vat-returns/${created.json.id}/approve`, { version: created.json.version }); if (approved.status !== 200) return approved;
    return req('POST', `/vat-returns/${created.json.id}/file`, { version: approved.json.version, filing_reference: 'REF-1' });
  };
  /** Findings of the year-close gate, read from the real close (which must be refused). */
  const yearFindings = async (fiscalYear = fy) => {
    const r = await req('POST', `/fiscal-years/${fiscalYear}/close`, {}); reply(r, 409);
    const find = (list: Array<{ code: string; count: number; detail?: string }>) => (code: string) => list.find((x) => x.code === code);
    return { blocker: find(r.json.blockers), warning: find(r.json.warnings), codes: (r.json.blockers as Array<{ code: string }>).map((x) => x.code) };
  };
  /** Signs in a user with the approved company role (policy version 1: the whole company, no separation of duties) and works as that user from then on. */
  const workAs = async (role: 'company_manager' | 'finance_manager') => {
    const user = await h.user(`${label}-${role}`), roleId = (await h.q<{ id: string }>('UPDATE roles SET authorization_policy_version=1 WHERE company_id=$1 AND authorization_policy_key=$2 RETURNING id', [id, role]))[0]!.id;
    await h.q('INSERT INTO memberships(user_id,company_id,role_id) VALUES($1,$2,$3)', [user.id, id, roleId]); await user.client.login(); actor = user.client;
    return user;
  };
  const month = async (first: string, fiscalYear?: string) => {
    const end = new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const found = (await h.q<{ id: string }>('SELECT id FROM monthly_close_periods WHERE company_id=$1 AND period_start=$2', [id, `${first.slice(0, 7)}-01`]))[0];
    return found?.id ?? reply(await req('POST', '/monthly-close-periods', { fiscal_year_id: fiscalYear ?? await yearOf(first), period_start: `${first.slice(0, 7)}-01`, period_end: end })).id as string;
  };
  const closeMonth = async (first: string) => req('POST', `/monthly-close-periods/${await month(first)}/close`, {});
  const monthState = async (first: string) => { const key = await month(first); return reply(await req('GET', '/monthly-close-periods'), 200).periods.find((p: { id: string }) => p.id === key); };
  let payrollAccounts: Record<string, string> | null = null;
  /** Payroll accounts and one employee working since `start`. */
  const payrollSetup = async (start: string) => {
    payrollAccounts = {};
    for (const [key, type, category] of [['earnings_expense', 'expense', 'operating_expense'], ['employer_contribution_expense', 'expense', 'operating_expense'], ['net_payroll_liability', 'liability', 'current_liability'], ['employee_deduction_liability', 'liability', 'current_liability'], ['employer_contribution_liability', 'liability', 'current_liability']] as const) {
      payrollAccounts[key] = await account(`PR${Object.keys(payrollAccounts).length + 1}`, type, category);
      await h.q('INSERT INTO payroll_account_mappings(company_id,mapping_key,account_id,created_by,updated_by) VALUES($1,$2,$3,$4,$4)', [id, key, payrollAccounts[key], owner.id]);
    }
    return (await h.q<{ id: string }>("INSERT INTO employees(company_id,employee_number,display_name,employment_start,created_by) VALUES($1,'E1','Employee',$2,$3) RETURNING id", [id, start, owner.id]))[0]!.id;
  };
  const payrollDraft = async (first: string, employee: string, salary = '4000.00') => {
    const draft = reply(await req('POST', '/payroll/drafts', { month: first })).draft;
    reply(await req('PUT', `/payroll/drafts/${draft.id}/employees/${employee}`, { version: 0, salary, housing_allowance: '0.00', transportation_allowance: '0.00', other_allowance: '0.00', bonus: '0.00', overtime: '0.00', deductions: '0.00', employer_contributions: '0.00' }), 200);
    return draft.id as string;
  };
  const payrollVersion = async (draft: string) => (await h.q<{ version: number }>('SELECT version FROM payroll_drafts WHERE id=$1', [draft]))[0]!.version;
  const payrollApprove = async (draft: string) => req('POST', `/payroll/drafts/${draft}/approve`, { version: await payrollVersion(draft) });
  const payrollPost = async (draft: string) => req('POST', `/payroll/drafts/${draft}/accounting-post`, {});
  const payrollLifecycle = async (draft: string, action: string) => req('POST', `/payroll/drafts/${draft}/lifecycle`, { action, reason: 'A reason of enough length' });
  /** Approved restatement of a closed year (IAS 8 case, evidence, assessment, approval, overlay lines). */
  const restate = async (fiscalYear: string, lines: Array<{ account_id: string; debit?: string; credit?: string }>, reference: string) => {
    const opened = reply(await req('POST', '/accounting-corrections', { title: reference, description: 'Prior-period VAT error', fiscal_year_id: fiscalYear, omitted_reference: reference, lines })).case;
    const evidence = reply(await req('POST', `/accounting-corrections/${opened.id}/evidence`, { reference: 'MEMO-1', note: 'memo' })).case;
    const assessed = reply(await req('POST', `/accounting-corrections/${opened.id}/assess`, { classification: 'prior_period_error', materiality: 'material', assessment_basis: 'accountant judgement', treatment: 'restatement_deferred', version: evidence.version }), 200).case;
    reply(await req('POST', `/accounting-corrections/${opened.id}/approve`, { note: 'ok', version: assessed.version }), 200);
    const r = reply(await req('POST', '/restatements', { correction_case_id: opened.id, title: reference, treatment_description: 'Restated comparative figures for VAT', basis_reference: 'Memo', evidence_reference: 'MEMO-1', materiality_note: 'Material', lines }));
    reply(await req('POST', `/restatements/${r.id}/approve`, { version: 1, note: 'ok' }), 200);
    return r.id as string;
  };
  return { id, year, fileVat, yearFindings, workAs, month, closeMonth, monthState, yearOf, payrollSetup, payrollDraft, payrollApprove, payrollPost, payrollLifecycle, get payrollAccounts() { return payrollAccounts!; }, restate, y, owner, holder, fy, a, bank, batch, supplier, customer, req, map, party, doc, review, tryJournal, repost, journal, obligation, recognise, purchase, sale, bankLine, differences, difference, correct, linesOf, vatPeriod, account,
    /** Later calls use this signed-in client. */ as: (client: typeof actor) => { actor = client; } };
}
export type VatCompany = Awaited<ReturnType<typeof vatCompany>>;
