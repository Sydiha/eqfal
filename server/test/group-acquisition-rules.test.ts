import { describe, expect, it } from 'vitest';
import { Measurement, Opening, RuleSet, computePeriod, mulDiv, parseMicro, selectRuleSet } from '../src/modules/group-accounting/group-acquisition-rules';

// Acceptance cases A1-A5 (Batch 2A). Every expected number is derived by hand in the comments, independently of the engine.
const c = (s: string) => BigInt(Math.round(Number(s) * 100));
const ROLES = { goodwill: 'GW', goodwill_amortisation_expense: 'GWA', goodwill_impairment_expense: 'GWI', nci_equity: 'NCI', nci_attribution: 'NCIA', retained_earnings_opening: 'REO', deferred_tax_liability: 'DTL',
  deferred_tax_asset: 'DTA', deferred_tax_expense: 'DTX', bargain_purchase_gain: 'GAIN', acquisition_cost_expense: 'ACQ' } as const;
const base = (rule: RuleSet, o: Partial<Measurement> = {}): Measurement => ({
  rule, parentMicro: parseMicro('100'), consideration: c('1000'), contingent: 0n, contingentProbable: false, costs: c('15'), costsLocation: 'capitalised_in_parent_investment',
  investmentCarrying: c('1015'), investmentAccount: 'INV', nciBasis: 'proportionate', nciFairValue: null, goodwillLifeMonths: 120, bargainEvidence: false, acquiredEquityBook: c('700'),
  equity: [{ account: 'SC', amount: c('500') }, { account: 'RE', amount: c('200') }],
  fv: [{ account: 'PPE', accountType: 'asset', book: c('500'), fair: c('600'), lifeMonths: 120, expenseAccount: 'DEP', dtaEvidence: false }],
  taxApplicable: true, taxRateMicro: parseMicro('20'), ...o });
const period = (profit: string, dividends = '0', months = 12) => ({ months, subsidiaryProfit: c(profit), dividends: c(dividends), impairment: 0n, contingentChange: 0n });
const balanced = (r: ReturnType<typeof computePeriod>) => expect(r.entries.reduce((t, e) => t + e.debit, 0n)).toBe(r.entries.reduce((t, e) => t + e.credit, 0n));
const line = (r: ReturnType<typeof computePeriod>, account: string) => r.entries.filter((e) => e.account === account).map((e) => ({ dr: e.debit, cr: e.credit }));

describe('A1: 100% acquisition, fair value uplift, deferred tax (three rule sets)', () => {
  // S equity 700; uplift 100; DTL = 100 x 20% = 20; net identifiable = 700 + 100 - 20 = 780; goodwill = 1,000 - 780 = 220 (costs of 15 are NOT in goodwill under IFRS / SMEs 2025).
  // Adjusted subsidiary profit = 150 reported - 10 depreciation + 2 deferred tax release = 142.
  // Consolidated profit (parent own profit 300 excluding capitalised costs): 300 + 150 - 10 + 2 - 15 acquisition costs = 427.
  it('IFRS', () => {
    const r = computePeriod(base('ifrs'), null, period('150'), ROLES);
    expect(r.blockers).toEqual([]);
    expect([r.acquisition.netIdentifiable, r.acquisition.goodwill, r.acquisition.costExpense]).toEqual([c('780'), c('220'), c('15')]);
    expect([r.closing.fvReleased, r.closing.deferredTaxReleased, r.closing.adjustedProfit]).toEqual([c('10'), c('2'), c('142')]);
    expect([r.closing.goodwillAmortisation, r.closing.goodwillCarrying, r.closing.deferredTaxLiability]).toEqual([0n, c('220'), c('18')]);
    // group effects on profit: depreciation -10, DT +2, acquisition cost -15
    const pl = (a: string) => line(r, a).reduce((t, x) => t + x.dr - x.cr, 0n);
    expect(-(pl('DEP') + pl('DTX') + pl('ACQ'))).toBe(c('-23'));
    expect(c('300') + c('150') + (-(pl('DEP') + pl('DTX') + pl('ACQ')))).toBe(c('427'));
    balanced(r);
  });
  it('IFRS: costs already expensed by the parent are not expensed twice (parent profit 285, investment 1,000)', () => {
    const r = computePeriod(base('ifrs', { costsLocation: 'expensed_in_parent_pl', investmentCarrying: c('1000') }), null, period('150'), ROLES);
    expect(r.blockers).toEqual([]);
    expect(line(r, 'ACQ')).toEqual([]);
    expect(r.acquisition.goodwill).toBe(c('220'));
    const pl = (a: string) => line(r, a).reduce((t, x) => t + x.dr - x.cr, 0n);
    expect(c('285') + c('150') - (pl('DEP') + pl('DTX') + pl('ACQ'))).toBe(c('427'));
    balanced(r);
  });
  it('SMEs 2025: goodwill amortised over 10 years: 22; consolidated profit 427 - 22 = 405; carrying 198', () => {
    const r = computePeriod(base('smes_2025'), null, period('150'), ROLES);
    expect([r.acquisition.goodwill, r.closing.goodwillAmortisation, r.closing.goodwillCarrying]).toEqual([c('220'), c('22'), c('198')]);
    const pl = (a: string) => line(r, a).reduce((t, x) => t + x.dr - x.cr, 0n);
    expect(c('300') + c('150') - (pl('DEP') + pl('DTX') + pl('ACQ') + pl('GWA'))).toBe(c('405'));
    balanced(r);
  });
  it('SMEs 2015: acquisition costs are part of the cost of the combination: goodwill 235, amortisation 23.50, carrying 211.50, no expense; profit 300 + 150 - 8 - 23.5 = 418.5', () => {
    const r = computePeriod(base('smes_2015'), null, period('150'), ROLES);
    expect([r.acquisition.cost, r.acquisition.goodwill, r.acquisition.costExpense, r.closing.goodwillAmortisation, r.closing.goodwillCarrying]).toEqual([c('1015'), c('235'), 0n, c('23.5'), c('211.5')]);
    const pl = (a: string) => line(r, a).reduce((t, x) => t + x.dr - x.cr, 0n);
    expect(c('300') + c('150') - (pl('DEP') + pl('DTX') + pl('GWA'))).toBe(c('418.5'));
    balanced(r);
  });
  it('SMEs 2015 with costs expensed by the parent: reversal credit 15, same goodwill and profit', () => {
    const r = computePeriod(base('smes_2015', { costsLocation: 'expensed_in_parent_pl', investmentCarrying: c('1000') }), null, period('150'), ROLES);
    expect(r.acquisition.goodwill).toBe(c('235'));
    expect(line(r, 'ACQ')).toEqual([{ dr: 0n, cr: c('15') }]);
    const pl = (a: string) => line(r, a).reduce((t, x) => t + x.dr - x.cr, 0n);
    expect(c('285') + c('150') - (pl('DEP') + pl('DTX') + pl('GWA') + pl('ACQ'))).toBe(c('418.5'));
    balanced(r);
  });
  it('IFRS goodwill impairment is an accountant input and reduces carrying; impairment above carrying is blocked', () => {
    const r = computePeriod(base('ifrs'), null, { ...period('150'), impairment: c('20') }, ROLES);
    expect([r.closing.goodwillImpairment, r.closing.goodwillCarrying]).toEqual([c('20'), c('200')]);
    balanced(r);
    expect(computePeriod(base('ifrs'), null, { ...period('150'), impairment: c('221') }, ROLES).blockers).toContain('IMPAIRMENT_EXCEEDS_CARRYING');
  });
});

describe('A2: 80% acquisition with NCI', () => {
  // S book equity 900 (SC 400 + RE 500), uplift +100, DTL 20 => net identifiable 980. Consideration 900.
  const a2 = (rule: RuleSet, o: Partial<Measurement> = {}) => base(rule, { parentMicro: parseMicro('80'), consideration: c('900'), costs: 0n, costsLocation: 'expensed_in_parent_pl', investmentCarrying: c('900'), acquiredEquityBook: c('900'),
    equity: [{ account: 'SC', amount: c('400') }, { account: 'RE', amount: c('500') }], ...o });
  it('proportionate NCI: NCI 196, goodwill 116; profit 100, dividends 50 => adjusted 92, NCI share 18.4, dividend 10, closing 204.4 (= 20% x (980 + 92 - 50))', () => {
    const r = computePeriod(a2('ifrs'), null, period('100', '50'), ROLES);
    expect(r.blockers).toEqual([]);
    expect([r.acquisition.nciAcq, r.acquisition.goodwill, r.closing.adjustedProfit, r.closing.nciProfitShare, r.closing.nciDividendShare, r.closing.nciClose]).toEqual([c('196'), c('116'), c('92'), c('18.4'), c('10'), c('204.4')]);
    expect(r.closing.nciClose).toBe(mulDiv(c('980') + c('92') - c('50'), 200000n, 1_000_000n));
    balanced(r);
  });
  it('IFRS NCI at fair value 230: goodwill 150; closing NCI 238.4 (= 204.4 + 34 goodwill attributable to NCI)', () => {
    const r = computePeriod(a2('ifrs', { nciBasis: 'fair_value', nciFairValue: c('230') }), null, period('100', '50'), ROLES);
    expect([r.acquisition.goodwill, r.closing.nciClose]).toEqual([c('150'), c('238.4')]);
    balanced(r);
  });
  it('SMEs: fair-value NCI is not allowed (fail closed); proportionate gives goodwill 116, amortisation 11.6, carrying 104.4, NCI 204.4', () => {
    expect(computePeriod(a2('smes_2025', { nciBasis: 'fair_value', nciFairValue: c('230') }), null, period('100', '50'), ROLES).blockers).toContain('NCI_FAIR_VALUE_NOT_ALLOWED_FOR_FRAMEWORK');
    const r = computePeriod(a2('smes_2025'), null, period('100', '50'), ROLES);
    expect([r.closing.goodwillAmortisation, r.closing.goodwillCarrying, r.closing.nciClose]).toEqual([c('11.6'), c('104.4'), c('204.4')]);
    balanced(r);
  });
  it('IFRS full-goodwill impairment of 30 is shared with NCI pro rata (6); proportionate impairment is borne by the parent only', () => {
    const full = computePeriod(a2('ifrs', { nciBasis: 'fair_value', nciFairValue: c('230') }), null, { ...period('100', '50'), impairment: c('30') }, ROLES);
    expect(full.closing.nciProfitShare).toBe(c('18.4') - c('6'));
    const prop = computePeriod(a2('ifrs'), null, { ...period('100', '50'), impairment: c('30') }, ROLES);
    expect(prop.closing.nciProfitShare).toBe(c('18.4'));
    balanced(full); balanced(prop);
  });
});

describe('A3: bargain purchase', () => {
  it('consideration 700 for net assets 800 => gain 100, goodwill 0; evidence of reassessment is required', () => {
    const m = base('ifrs', { consideration: c('700'), costs: 0n, costsLocation: 'expensed_in_parent_pl', investmentCarrying: c('700'), acquiredEquityBook: c('800'), equity: [{ account: 'SC', amount: c('800') }], fv: [], taxApplicable: false });
    expect(computePeriod(m, null, period('0'), ROLES).blockers).toContain('BARGAIN_PURCHASE_REASSESSMENT_EVIDENCE_MISSING');
    const r = computePeriod({ ...m, bargainEvidence: true }, null, period('0'), ROLES);
    expect([r.acquisition.goodwill, r.acquisition.gain]).toEqual([0n, c('100')]);
    expect(line(r, 'GAIN')).toEqual([{ dr: 0n, cr: c('100') }]);
    balanced(r);
  });
});

describe('A4: contingent consideration (framework differences)', () => {
  const m = (rule: RuleSet, o: Partial<Measurement> = {}) => base(rule, { contingent: c('60'), contingentProbable: true, investmentCarrying: c('1075'), ...o });
  it('IFRS and SMEs 2025: fair value 60 is part of consideration, costs expensed: goodwill 1,060 - 780 = 280', () => {
    for (const rule of ['ifrs', 'smes_2025'] as const) { const r = computePeriod(m(rule), null, period('150'), ROLES); expect([r.blockers, r.acquisition.goodwill, r.acquisition.cost]).toEqual([[], c('280'), c('1060')]); balanced(r); }
  });
  it('SMEs 2015: included only when probable and measurable: cost 1,075 => goodwill 295; not probable => 235 with the parent carrying 1,015', () => {
    expect(computePeriod(m('smes_2015'), null, period('150'), ROLES).acquisition.goodwill).toBe(c('295'));
    const r = computePeriod(m('smes_2015', { contingentProbable: false, investmentCarrying: c('1015') }), null, period('150'), ROLES);
    expect([r.blockers, r.acquisition.goodwill]).toEqual([[], c('235')]);
  });
  it('a post-acquisition change of contingent consideration is unsupported under SMEs 2015 (cost adjustment) and is fail-closed', () => {
    expect(computePeriod(m('smes_2015'), null, { ...period('150'), contingentChange: c('-20') }, ROLES).blockers).toContain('CONTINGENT_COST_ADJUSTMENT_UNSUPPORTED');
  });
  it('the parent investment must carry exactly the expected amount', () => {
    expect(computePeriod(m('ifrs', { investmentCarrying: c('1015') }), null, period('150'), ROLES).blockers).toContain('INVESTMENT_CARRYING_MISMATCH');
  });
});

describe('A5: second period and opening balance continuity', () => {
  it('opening NCI 204.4 and cumulative effects carried; profit 60 => adjusted 52, NCI share 10.4, closing 214.8; DTL remaining 16', () => {
    const m = base('ifrs', { parentMicro: parseMicro('80'), consideration: c('900'), costs: 0n, costsLocation: 'expensed_in_parent_pl', investmentCarrying: c('900'), acquiredEquityBook: c('900'), equity: [{ account: 'SC', amount: c('400') }, { account: 'RE', amount: c('500') }] });
    const y1 = computePeriod(m, null, period('100', '50'), ROLES);
    const opening: Opening = { cumMonths: y1.closing.cumMonths, goodwillCumAmort: y1.closing.goodwillCumAmort, goodwillCumImpair: y1.closing.goodwillCumImpair, nciClose: y1.closing.nciClose };
    const y2 = computePeriod(m, opening, period('60'), ROLES);
    expect(y2.blockers).toEqual([]);
    expect([y2.closing.adjustedProfit, y2.closing.nciProfitShare, y2.closing.nciClose, y2.closing.deferredTaxLiability, y2.closing.goodwillCarrying]).toEqual([c('52'), c('10.4'), c('214.8'), c('16'), c('116')]);
    // cumulative prior-period effect on opening retained earnings: depreciation 10 - deferred tax 2 + NCI build-up (204.4 - 196 = 8.4) = 16.4 debit
    expect(line(y2, 'REO')).toEqual([{ dr: c('16.4'), cr: 0n }]);
    balanced(y2);
  });
  it('a missing role is reported, never defaulted; non-whole months are blocked', () => {
    const { goodwill: _g, ...rest } = ROLES;
    expect(computePeriod(base('ifrs'), null, period('150'), rest).missingRoles).toEqual(['goodwill']);
    expect(computePeriod(base('ifrs'), null, period('150', '0', 0), ROLES).blockers).toContain('PERIOD_NOT_WHOLE_MONTHS');
  });
});

describe('rule-set selection is by acquisition date and approved policy', () => {
  it('SMEs: before the third-edition application date => 2015; on or after => 2025; undefined => blocked', () => {
    const pol = { smes_third_edition_application_date: '2027-01-01' };
    expect(selectRuleSet('IFRS for SMEs', pol, '2026-12-31')).toBe('smes_2015');
    expect(selectRuleSet('IFRS for SMEs', pol, '2027-01-01')).toBe('smes_2025');
    expect(selectRuleSet('IFRS for SMEs', { smes_third_edition_application_date: 'not_applied' }, '2030-01-01')).toBe('smes_2015');
    expect(selectRuleSet('IFRS for SMEs', {}, '2027-01-01')).toBeNull();
    expect(selectRuleSet('IFRS', {}, '2020-01-01')).toBe('ifrs');
    expect(selectRuleSet('Other / accountant-reviewed', {}, '2026-01-01')).toBeNull();
  });
});
