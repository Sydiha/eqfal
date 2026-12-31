import { randomUUID } from 'crypto';
import { expect } from 'vitest';
import type { startHarness } from './http-pg';

type Harness = Awaited<ReturnType<typeof startHarness>>;
type Line = [account: string, debit: string, credit: string, memo?: string | null];

export const ok = (r: { status: number; json: any }, status = 201) => { expect(r.status, JSON.stringify(r.json)).toBe(status); return r.json; };

/** A company with a classified chart of accounts, an approved accounting profile, one bank account and one open 2026 year. Journals go through the real HTTP API. */
export async function ledgerCompany(h: Harness, label: string, options: { vat?: boolean } = {}) {
  const vat = options.vat === true;
  const owner = await h.user(`${label}-own`);
  const id = await h.company(label, owner.id);
  await owner.client.login();
  const fy = await h.fiscalYear(id, 'FY26', '2026-01-01', '2026-12-31');
  await h.q(`INSERT INTO company_accounting_profiles(company_id,version_no,workflow_status,accounting_framework,functional_currency,reporting_currency,first_live_accounting_date,vat_status,tax_treatment,ownership_context,wht_profile,has_non_resident_dealings,effective_from,prepared_by_user_id,approved_by_user_id,approved_at,vat_registration_number,vat_registered_from,vat_filing_frequency)
     VALUES($1,1,'approved','IFRS','SAR','SAR','2025-01-01',$3,'zakat_applicable','saudi_gcc_only','not_currently_applicable','no','2025-01-01',$2,$2,NOW(),$4,$5,$6)`,
    [id, owner.id, vat ? 'registered' : 'not_registered', vat ? '300000000000003' : null, vat ? '2025-01-01' : null, vat ? 'quarterly' : null]);
  const account = async (code: string, type: string, category: string, flow = 'operating') => {
    const a = await h.account(id, code, type, category);
    await h.q('UPDATE accounts SET cash_flow_category=$2 WHERE id=$1', [a, flow]);
    return a;
  };
  const a = {
    bank: await account('BANK', 'asset', 'current_asset'), ar: await account('AR', 'asset', 'current_asset'), ap: await account('AP', 'liability', 'current_liability'),
    vatIn: await account('VATIN', 'asset', 'current_asset'), vatOut: await account('VATOUT', 'liability', 'current_liability'),
    capital: await account('CAP', 'equity', 'equity', 'financing'), retained: await account('RE', 'equity', 'equity', 'financing'),
    revenue: await account('REV', 'revenue', 'revenue'), gain: await account('GAIN', 'revenue', 'other_income'), expense: await account('EXP', 'expense', 'operating_expense'), loss: await account('LOSS', 'expense', 'other_expense'),
    fa: await account('FA', 'asset', 'non_current_asset', 'investing'), accdep: await account('ACCDEP', 'asset', 'non_current_asset', 'investing'), dep: await account('DEP', 'expense', 'operating_expense'),
  };
  await h.q("UPDATE accounts SET cash_role='cash' WHERE id=$1", [a.bank]);
  if (vat) await h.mapVat(id, owner.id, { output: a.vatOut, input: a.vatIn });
  const bank = (await h.q<{ id: string }>("INSERT INTO bank_accounts(company_id,display_name,currency_code,created_by) VALUES($1,'Main','SAR',$2) RETURNING id", [id, owner.id]))[0]!.id;
  const batch = (await h.q<{ id: string }>("INSERT INTO bank_import_batches(company_id,bank_account_id,original_filename,mime_type,source_format,storage_key,file_sha256,status,created_by) VALUES($1,$2,'s.csv','text/csv','csv',$3,$3,'confirmed',$4) RETURNING id", [id, bank, `k-${randomUUID()}`, owner.id]))[0]!.id;
  await h.q('INSERT INTO bank_account_ledger_links(company_id,bank_account_id,account_id,valid_from,created_by) VALUES($1,$2,$3,$4,$5)', [id, bank, a.bank, '2025-01-01', owner.id]);
  const party = async (name: string, type: string) => (await h.q<{ id: string }>('INSERT INTO counterparties(company_id,name,type,created_by_user_id) VALUES($1,$2,$3,$4) RETURNING id', [id, name, type, owner.id]))[0]!.id;
  const supplier = await party('Supplier', 'supplier'), customer = await party('Customer', 'customer');

  const req = (method: string, url: string, body?: unknown, headers?: Record<string, string>) => owner.client.req(method, url, body, headers);
  /** Creates, fills and posts a journal; the first refusal is returned. */
  async function journal(date: string, lines: Line[], extra: Record<string, unknown> = {}) {
    const created = await req('POST', '/journals', { fiscal_year_id: extra['fiscal_year_id'] ?? fy, accounting_date: date, description: 'x', ...extra });
    if (created.status !== 201) return created;
    const filled = await req('PUT', `/journals/${created.json.id}/lines`, { lines: lines.map(([account_id, debit, credit, memo]) => ({ account_id, debit, credit, memo: memo ?? null })) }, { 'if-match': String(created.json.version ?? 1) });
    if (filled.status !== 200) return filled;
    return req('POST', `/journals/${created.json.id}/post`, {});
  }
  let row = 0;
  const bankTx = async (date: string, amount: string) => { row += 1; return (await h.q<{ id: string }>("INSERT INTO bank_transactions(company_id,bank_account_id,import_batch_id,transaction_date,amount,currency_code,source_row_number,fingerprint,fingerprint_strength) VALUES($1,$2,$3,$4,$5,'SAR',$6,$7,'strong') RETURNING id", [id, bank, batch, date, amount, row, `fp-${randomUUID()}`]))[0]!.id; };
  const document = async (type: string, total: string, date: string, counterparty: string) => (await h.q<{ id: string }>("INSERT INTO documents(company_id,uploaded_by_user_id,original_filename,mime_type,size_bytes,storage_key,sha256,status,document_type,document_date,total_amount,counterparty_id) VALUES($1,$2,'d.pdf','application/pdf',10,$3,$4,'approved',$5,$6,$7,$8) RETURNING id", [id, owner.id, `k-${randomUUID()}`, randomUUID().replace(/-/g, '').padEnd(64, '0'), type, date, total, counterparty]))[0]!.id;
  const trialBalance = async () => {
    const out: Record<string, number> = {};
    for (const r of ok(await req('GET', `/trial-balance?fiscal_year_id=${fy}`), 200).accounts as any[]) { const v = Number(r.debit_balance) - Number(r.credit_balance); if (v) out[r.code] = v; }
    return out;
  };
  const cashFlow = async (query = '') => req('GET', `/financial-statements/cash-flow?fiscal_year_id=${fy}${query}`);
  return { id, owner, fy, a, bank, supplier, customer, req, journal, bankTx, document, trialBalance, cashFlow };
}
export type LedgerCompany = Awaited<ReturnType<typeof ledgerCompany>>;
