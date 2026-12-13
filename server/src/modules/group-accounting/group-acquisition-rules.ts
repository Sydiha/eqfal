/**
 * Batch 2A acquisition-accounting engine: PURE, exact (integer halalas, BigInt), no I/O.
 *
 * Every treatment below is a versioned rule of a rule set (full IFRS, IFRS for SMEs second edition 2015, IFRS for SMEs third edition 2025). No account, company, rate or
 * framework is hard-coded: accounts come from the group's role mapping and the acquisition measurement, the rate and applicability from the approved tax setting, and the
 * rule set is chosen from the approved policy and the ACQUISITION DATE (SMEs 2025 transition A21/A22: prospective by acquisition date).
 * Anything the rules cannot prove is returned as a blocker code; nothing is guessed and nothing is plugged. NOT an accounting compliance conclusion until a qualified accountant approves.
 */
export type RuleSet = 'ifrs' | 'smes_2015' | 'smes_2025';
export const RULE_SET_VERSION = '2026-12-13.1';
export const RULE_SETS: readonly RuleSet[] = ['ifrs', 'smes_2015', 'smes_2025'];

export const ROLE_SPECS = {
  goodwill: ['asset'], goodwill_amortisation_expense: ['expense'], goodwill_impairment_expense: ['expense'],
  nci_equity: ['equity'], nci_attribution: ['equity'], retained_earnings_opening: ['equity'],
  deferred_tax_liability: ['liability'], deferred_tax_asset: ['asset'], deferred_tax_expense: ['expense'],
  bargain_purchase_gain: ['revenue'], acquisition_cost_expense: ['expense'],
} as const;
export type Role = keyof typeof ROLE_SPECS;
export const ROLES = Object.keys(ROLE_SPECS) as Role[];

export type EquityLine = { account: string; amount: bigint };
export type FvLine = { account: string; accountType: 'asset' | 'liability'; book: bigint; fair: bigint; lifeMonths: number | null; expenseAccount: string | null; dtaEvidence: boolean };
export type Measurement = {
  rule: RuleSet; parentMicro: bigint; consideration: bigint; contingent: bigint; contingentProbable: boolean;
  costs: bigint; costsLocation: 'capitalised_in_parent_investment' | 'expensed_in_parent_pl'; investmentCarrying: bigint; investmentAccount: string;
  nciBasis: 'proportionate' | 'fair_value'; nciFairValue: bigint | null; goodwillLifeMonths: number | null; bargainEvidence: boolean;
  acquiredEquityBook: bigint; equity: EquityLine[]; fv: FvLine[]; taxApplicable: boolean; taxRateMicro: bigint;
};
/** Closing state of the previous period (null = this is the acquisition period). */
export type Opening = { cumMonths: number; goodwillCumAmort: bigint; goodwillCumImpair: bigint; nciClose: bigint } | null;
export type PeriodInput = { months: number; subsidiaryProfit: bigint; dividends: bigint; impairment: bigint; contingentChange: bigint };
export type Entry = { account: string; debit: bigint; credit: bigint; memo: string };

const FULL = 1_000_000n; // 100% in micro-percent (NUMERIC(7,4) -> x10000)
/** Half away from zero, one rounding per call. */
export function mulDiv(a: bigint, n: bigint, d: bigint): bigint {
  const neg = (a < 0n) !== (n < 0n);
  const x = (a < 0n ? -a : a) * (n < 0n ? -n : n);
  const q = (2n * x + d) / (2n * d);
  return neg ? -q : q;
}
export function parseMicro(pct: string): bigint {
  const m = /^(\d{1,3})(?:\.(\d{1,4}))?$/.exec(pct);
  if (!m) throw new Error('PERCENTAGE_INVALID');
  return BigInt(m[1]!) * 10000n + BigInt((m[2] ?? '').padEnd(4, '0'));
}
const cum = (total: bigint, months: number, life: number | null) => (life && life > 0 ? mulDiv(total, BigInt(Math.min(months, life)), BigInt(life)) : 0n);

export type AcquisitionDate = {
  includedContingent: bigint; cost: bigint; expectedCarrying: bigint; netIdentifiable: bigint; nciMicro: bigint; nciAcq: bigint;
  goodwill: bigint; gain: bigint; costExpense: bigint; costReversal: bigint;
  lines: Array<{ u: bigint; dt: bigint }>; equityTotal: bigint; blockers: string[];
};

/** Acquisition-date measurement (all rule sets); the same inputs always give the same figures. */
export function acquire(m: Measurement): AcquisitionDate {
  const blockers: string[] = [];
  const includedContingent = m.rule === 'smes_2015' ? (m.contingentProbable ? m.contingent : 0n) : m.contingent;
  const capitalised = m.costsLocation === 'capitalised_in_parent_investment';
  const cost = m.rule === 'smes_2015' ? m.consideration + includedContingent + m.costs : m.consideration + includedContingent;
  const expectedCarrying = m.consideration + includedContingent + (capitalised ? m.costs : 0n);
  if (m.investmentCarrying !== expectedCarrying) blockers.push('INVESTMENT_CARRYING_MISMATCH');
  const equityTotal = m.equity.reduce((t, e) => t + e.amount, 0n);
  if (equityTotal !== m.acquiredEquityBook) blockers.push('EQUITY_LINES_MISMATCH');
  if (m.parentMicro <= 0n || m.parentMicro > FULL) blockers.push('PARENT_PERCENTAGE_INVALID');
  const lines = m.fv.map((l) => {
    const diff = l.fair - l.book;
    const u = l.accountType === 'asset' ? diff : -diff;
    const dt = m.taxApplicable ? mulDiv(u, m.taxRateMicro, FULL) : 0n;
    if (dt < 0n && !l.dtaEvidence) blockers.push('DEFERRED_TAX_ASSET_EVIDENCE_MISSING');
    if (u !== 0n && l.lifeMonths !== null && l.lifeMonths <= 0) blockers.push('FAIR_VALUE_LINE_LIFE_INVALID');
    if (u !== 0n && l.lifeMonths !== null && !l.expenseAccount) blockers.push('FAIR_VALUE_EXPENSE_ACCOUNT_MISSING');
    return { u, dt };
  });
  const uSum = lines.reduce((t, l) => t + l.u, 0n), dtSum = lines.reduce((t, l) => t + l.dt, 0n);
  const netIdentifiable = equityTotal + uSum - dtSum;
  const nciMicro = FULL - m.parentMicro;
  let nciAcq = 0n, nciInvalid = false;
  if (nciMicro > 0n) {
    if (m.nciBasis === 'fair_value') {
      if (m.rule !== 'ifrs') { blockers.push('NCI_FAIR_VALUE_NOT_ALLOWED_FOR_FRAMEWORK'); nciInvalid = true; }
      else if (m.nciFairValue === null) { blockers.push('NCI_FAIR_VALUE_REQUIRED'); nciInvalid = true; }
      else nciAcq = m.nciFairValue;
    } else nciAcq = mulDiv(netIdentifiable, nciMicro, FULL);
  }
  const raw = cost + nciAcq - netIdentifiable;
  const goodwill = raw > 0n ? raw : 0n, gain = raw < 0n ? -raw : 0n;
  if (gain > 0n && !m.bargainEvidence && !nciInvalid) blockers.push('BARGAIN_PURCHASE_REASSESSMENT_EVIDENCE_MISSING');
  if (m.rule !== 'ifrs' && goodwill > 0n && !m.goodwillLifeMonths) blockers.push('GOODWILL_USEFUL_LIFE_REQUIRED');
  // Acquisition-related costs: expense under IFRS 3 / SMEs 2025, part of the cost of the combination under SMEs 2015. Never both.
  const costExpense = m.rule !== 'smes_2015' && capitalised ? m.costs : 0n;      // parent capitalised them: reclassify to expense in the group
  const costReversal = m.rule === 'smes_2015' && !capitalised ? m.costs : 0n;    // parent expensed them: they belong to goodwill under 2015
  return { includedContingent, cost, expectedCarrying, netIdentifiable, nciMicro, nciAcq, goodwill, gain, costExpense, costReversal, lines, equityTotal, blockers: [...new Set(blockers)] };
}

export type PeriodResult = {
  blockers: string[]; entries: Entry[];
  closing: { cumMonths: number; goodwillCumAmort: bigint; goodwillCumImpair: bigint; goodwillCarrying: bigint; nciOpen: bigint; nciClose: bigint; nciProfitShare: bigint; nciDividendShare: bigint;
    adjustedProfit: bigint; fvReleased: bigint; deferredTaxReleased: bigint; goodwillAmortisation: bigint; goodwillImpairment: bigint; deferredTaxLiability: bigint };
  acquisition: AcquisitionDate; missingRoles: Role[];
};

export function computePeriod(m: Measurement, opening: Opening, p: PeriodInput, roles: Partial<Record<Role, string>>): PeriodResult {
  const a = acquire(m);
  const blockers = [...a.blockers];
  const first = opening === null;
  const missing = new Set<Role>();
  const acct = (r: Role) => { const v = roles[r]; if (!v) { missing.add(r); return ''; } return v; };
  const before = opening?.cumMonths ?? 0, after = before + p.months;
  if (p.months <= 0) blockers.push('PERIOD_NOT_WHOLE_MONTHS');
  if (m.rule === 'smes_2015' && p.contingentChange !== 0n) blockers.push('CONTINGENT_COST_ADJUSTMENT_UNSUPPORTED');
  if (p.impairment < 0n) blockers.push('IMPAIRMENT_NEGATIVE');

  const entries: Entry[] = [];
  const dr = (account: string, amount: bigint, memo: string) => { if (amount > 0n) entries.push({ account, debit: amount, credit: 0n, memo }); };
  const cr = (account: string, amount: bigint, memo: string) => { if (amount > 0n) entries.push({ account, debit: 0n, credit: amount, memo }); };
  const sg = (account: string, v: bigint, memo: string) => (v >= 0n ? dr(account, v, memo) : cr(account, -v, memo));

  // Cumulative amounts (rounded once per cumulative point, so periods never drift).
  const relB = m.fv.map((l, i) => cum(a.lines[i]!.u, before, l.lifeMonths)), relA = m.fv.map((l, i) => cum(a.lines[i]!.u, after, l.lifeMonths));
  const dtB = m.fv.map((l, i) => cum(a.lines[i]!.dt, before, l.lifeMonths)), dtA = m.fv.map((l, i) => cum(a.lines[i]!.dt, after, l.lifeMonths));
  const amortises = m.rule !== 'ifrs' && a.goodwill > 0n;
  const amortB = opening?.goodwillCumAmort ?? 0n, impB = opening?.goodwillCumImpair ?? 0n;
  let amort = amortises ? cum(a.goodwill, after, m.goodwillLifeMonths) - cum(a.goodwill, before, m.goodwillLifeMonths) : 0n;
  const room = a.goodwill - amortB - impB;
  if (amort > room) amort = room < 0n ? 0n : room;
  if (p.impairment > room - amort) blockers.push('IMPAIRMENT_EXCEEDS_CARRYING');
  const imp = p.impairment;
  const nciOpen = first ? a.nciAcq : opening!.nciClose;

  // ---- elimination of the acquisition-date balances at their carrying value at the start of the period (cumulative; recomputed every run)
  for (const e of m.equity) dr(e.account, e.amount, 'equity at acquisition date');
  m.fv.forEach((l, i) => sg(l.account, a.lines[i]!.u - relB[i]!, 'fair value adjustment, opening carrying'));
  dr(acct('goodwill'), a.goodwill - amortB - impB, 'goodwill, opening carrying');
  m.fv.forEach((_, i) => { const d = a.lines[i]!.dt - dtB[i]!; if (d > 0n) cr(acct('deferred_tax_liability'), d, 'deferred tax on fair value adjustment'); else if (d < 0n) dr(acct('deferred_tax_asset'), -d, 'deferred tax on fair value adjustment'); });
  cr(acct('nci_equity'), nciOpen, 'non-controlling interest, opening');
  cr(m.investmentAccount, m.investmentCarrying, 'investment in subsidiary');
  const priorEffects = relB.reduce((t, x) => t + x, 0n) - dtB.reduce((t, x) => t + x, 0n) + amortB + impB + (nciOpen - a.nciAcq);
  if (first) {
    dr(acct('acquisition_cost_expense'), a.costExpense, 'acquisition-related costs expensed (reclassified from investment)');
    cr(acct('acquisition_cost_expense'), a.costReversal, 'acquisition-related costs belong to the cost of the combination');
    cr(acct('bargain_purchase_gain'), a.gain, 'gain on a bargain purchase');
  } else sg(acct('retained_earnings_opening'), priorEffects + a.costExpense - a.costReversal - a.gain, 'cumulative prior-period consolidation effects');

  // ---- current period
  let fvReleased = 0n, dtReleased = 0n;
  m.fv.forEach((l, i) => {
    const d = relA[i]! - relB[i]!; fvReleased += d;
    if (d !== 0n) { sg(l.account, -d, 'release of fair value adjustment'); if (l.expenseAccount) sg(l.expenseAccount, d, 'depreciation of fair value adjustment'); }
    const t = dtA[i]! - dtB[i]!; dtReleased += t;
    if (t > 0n) { dr(acct('deferred_tax_liability'), t, 'release of deferred tax'); cr(acct('deferred_tax_expense'), t, 'release of deferred tax'); }
    else if (t < 0n) { cr(acct('deferred_tax_asset'), -t, 'release of deferred tax asset'); dr(acct('deferred_tax_expense'), -t, 'release of deferred tax asset'); }
  });
  dr(acct('goodwill_amortisation_expense'), amort, 'goodwill amortisation'); cr(acct('goodwill'), amort, 'goodwill amortisation');
  dr(acct('goodwill_impairment_expense'), imp, 'goodwill impairment'); cr(acct('goodwill'), imp, 'goodwill impairment');
  const adjustedProfit = p.subsidiaryProfit - fvReleased + dtReleased;
  let nciShare = 0n, nciDiv = 0n;
  if (a.nciMicro > 0n) {
    nciShare = mulDiv(adjustedProfit, a.nciMicro, FULL) - (m.nciBasis === 'fair_value' ? mulDiv(imp, a.nciMicro, FULL) : 0n);
    nciDiv = mulDiv(p.dividends, a.nciMicro, FULL);
    if (nciShare >= 0n) { dr(acct('nci_attribution'), nciShare, 'profit attributable to NCI'); cr(acct('nci_equity'), nciShare, 'profit attributable to NCI'); }
    else { cr(acct('nci_attribution'), -nciShare, 'loss attributable to NCI'); dr(acct('nci_equity'), -nciShare, 'loss attributable to NCI'); }
    dr(acct('nci_equity'), nciDiv, 'dividends to NCI'); cr(acct('nci_attribution'), nciDiv, 'dividends to NCI');
  }
  const debit = entries.reduce((t, e) => t + e.debit, 0n), credit = entries.reduce((t, e) => t + e.credit, 0n);
  if (debit !== credit && missing.size === 0 && blockers.length === 0) blockers.push('CONSOLIDATION_ENTRY_UNBALANCED');
  const dtlCarry = m.fv.reduce((t, _, i) => t + a.lines[i]!.dt - dtA[i]!, 0n);
  return {
    blockers: [...new Set(blockers)], entries, missingRoles: [...missing], acquisition: a,
    closing: { cumMonths: after, goodwillCumAmort: amortB + amort, goodwillCumImpair: impB + imp, goodwillCarrying: a.goodwill - amortB - amort - impB - imp, nciOpen, nciClose: nciOpen + nciShare - nciDiv,
      nciProfitShare: nciShare, nciDividendShare: nciDiv, adjustedProfit, fvReleased, deferredTaxReleased: dtReleased, goodwillAmortisation: amort, goodwillImpairment: imp, deferredTaxLiability: dtlCarry },
  };
}

/** Rule set from the framework, the approved v2 policy and the ACQUISITION date. Unknown or missing = blocked. */
export function selectRuleSet(framework: string, policy: Record<string, unknown>, acquisitionDate: string): RuleSet | null {
  if (framework === 'IFRS') return 'ifrs';
  if (framework !== 'IFRS for SMEs') return null;
  const v = policy['smes_third_edition_application_date'];
  if (v === 'not_applied') return 'smes_2015';
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? (acquisitionDate >= v ? 'smes_2025' : 'smes_2015') : null;
}

export const fmt = (v: bigint) => `${v < 0n ? '-' : ''}${(v < 0n ? -v : v) / 100n}.${String((v < 0n ? -v : v) % 100n).padStart(2, '0')}`;
