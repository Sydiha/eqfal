import { agree } from './detect';
import type { VatCompany } from './vat-company';

/**
 * A second set of books, kept beside the system under test. It imports nothing from src: amounts are whole halalas, an entry is a list of signed amounts
 * (debit positive, credit negative), and every report is added up again from the entries. `compareReports` reads the real reports and names the first figure that differs.
 */
export type Key = keyof VatCompany['a'] & string;
export type Entry = { date: string; lines: Array<[Key, bigint]> };
export type OpenItem = { side: 'receivable' | 'payable'; date: string; total: bigint; paid: Array<{ date: string; amount: bigint }> };
type Kind = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
const KIND: Record<Key, Kind> = { bank: 'asset', custody: 'asset', ar: 'asset', vatIn: 'asset', equipment: 'asset', ap: 'liability', vatOut: 'liability', vatPay: 'liability', capital: 'equity', retained: 'equity', revenue: 'revenue', expense: 'expense' };
const KEYS = Object.keys(KIND) as Key[];

/** 12.3 and 12.30 are the same amount: everything is compared as halalas with two decimals. */
export const sar = (halalas: bigint): string => `${halalas < 0n ? '-' : ''}${(halalas < 0n ? -halalas : halalas) / 100n}.${String((halalas < 0n ? -halalas : halalas) % 100n).padStart(2, '0')}`;
export function halalas(value: unknown): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value));
  if (!match) throw new Error(`Not an amount in halalas: ${JSON.stringify(value)}`);
  const size = BigInt(match[2]!) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'));
  return match[1] ? -size : size;
}
/** VAT of a net amount at 15 %, half a halala rounded up. */
export const vat15 = (net: bigint): bigint => (net * 15n + 50n) / 100n;

export class Books {
  readonly entries: Entry[] = [];
  readonly items: OpenItem[] = [];
  post(date: string, lines: Array<[Key, bigint]>): void {
    if (lines.reduce((sum, [, amount]) => sum + amount, 0n) !== 0n) throw new Error('The expected entry itself is not balanced');
    this.entries.push({ date, lines });
  }
  /** Debit minus credit of an account in a range. */
  net(key: Key, from: string, to: string): bigint {
    return this.entries.filter((e) => e.date >= from && e.date <= to).flatMap((e) => e.lines).filter(([k]) => k === key).reduce((sum, [, amount]) => sum + amount, 0n);
  }
  private sum(kinds: Kind[], from: string, to: string): bigint { return KEYS.filter((k) => kinds.includes(KIND[k])).reduce((sum, k) => sum + this.net(k, from, to), 0n); }
  profit(from: string, to: string): bigint { return -this.sum(['revenue', 'expense'], from, to); }
  assets(from: string, to: string): bigint { return this.sum(['asset'], from, to); }
  liabilities(from: string, to: string): bigint { return -this.sum(['liability'], from, to); }
  equity(from: string, to: string): bigint { return -this.sum(['equity'], from, to) + this.profit(from, to); }
  open(side: OpenItem['side'], asOf: string): bigint {
    return this.items.filter((i) => i.side === side && i.date <= asOf).reduce((sum, i) => sum + i.total - i.paid.filter((p) => p.date <= asOf).reduce((s, p) => s + p.amount, 0n), 0n);
  }
}

/** Reads trial balance, general ledger, the four statements, the register and the aging as of `to`, and compares each figure with `books`. */
export async function compareReports(co: VatCompany, books: Books, from: string, to: string, fiscalYear = co.fy): Promise<void> {
  const start = `${to.slice(0, 4)}-01-01`, year = `fiscal_year_id=${fiscalYear}`, range = `${year}&start_date=${from}&end_date=${to}`;
  const read = async (url: string) => { const r = await co.req('GET', url); agree(`GET ${url}`, 200, r.status === 200 ? 200 : { status: r.status, answer: r.json }); return r.json; };

  const trial = await read(`/trial-balance?${range}`) as { accounts: Array<Record<string, string>> };
  const row = (key: Key) => trial.accounts.find((a) => a['account_id'] === co.a[key])!;
  agree(`trial balance ${from}..${to}, debit minus credit per account`, Object.fromEntries(KEYS.map((k) => [k, sar(books.net(k, from, to))])),
    Object.fromEntries(KEYS.map((k) => [k, sar(halalas(row(k)['debit_balance']) - halalas(row(k)['credit_balance']))])));
  const column = (name: string) => trial.accounts.reduce((sum, a) => sum + halalas(a[name]), 0n);
  agree(`trial balance ${from}..${to}, total debits equal total credits`, sar(column('debit_movement')), sar(column('credit_movement')));

  for (const key of ['bank', 'expense'] as const) {
    const ledger = (await read(`/general-ledger?${range}&account_id=${co.a[key]}`)).activity as Array<{ running_balance: string }>;
    agree(`general ledger of ${key} ${from}..${to}, last running balance`, sar(books.net(key, from, to)), sar(halalas(ledger.at(-1)?.running_balance ?? '0')));
  }

  const income = await read(`/financial-statements/profit-or-loss?${range}`);
  agree(`income statement ${from}..${to}, profit`, sar(books.profit(from, to)), sar(halalas(income.profit_or_loss)));
  const position = await read(`/financial-statements/financial-position?${year}&as_of_date=${to}`);
  agree(`financial position at ${to}`, { assets: sar(books.assets(start, to)), liabilities: sar(books.liabilities(start, to)), equity: sar(books.equity(start, to)), balanced: true },
    { assets: sar(halalas(position.total_assets)), liabilities: sar(halalas(position.total_liabilities)), equity: sar(halalas(position.total_equity)), balanced: position.accounting_equation.balanced });
  const equity = await read(`/financial-statements/changes-in-equity?${range}`);
  agree(`changes in equity ${from}..${to}`, { closing: sar(books.equity(start, to)), difference: '0.00' }, { closing: sar(halalas(equity.closing_equity)), difference: sar(halalas(equity.reconciliation.difference)) });
  const cash = await read(`/financial-statements/cash-flow?${range}`);
  agree(`cash flow ${from}..${to}, closing cash`, { closing: sar(books.net('bank', start, to)), balanced: true }, { closing: sar(halalas(cash.closing_cash_and_cash_equivalents)), balanced: cash.reconciliation.balanced });

  const register = await read(`/subledger-reconciliation?as_of_date=${to}`), aging = await read(`/obligations/aging?as_of_date=${to}`);
  for (const [side, key, sign, list] of [['receivable', 'ar', 1n, aging.receivables], ['payable', 'ap', -1n, aging.payables]] as const) {
    const open = sar(books.open(side, to));
    agree(`${side} at ${to}: ledger, register and aging`, { expected_ledger: open, ledger: open, register: open, difference: '0.00', aging: open },
      { expected_ledger: sar(sign * books.net(key, '0000-00-00', to)), ledger: sar(halalas(register[side].ledger_balance)), register: sar(halalas(register[side].register_balance)), difference: sar(halalas(register[side].difference)), aging: sar(halalas(list.total_outstanding)) });
  }
}
