import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatMoney } from '../money-format';

const css = (name: string) => readFileSync(resolve(__dirname, '../components', name), 'utf8');

describe('EQFAL-UI-001 financial display and responsive UI', () => {
  it('Home recent transactions stack on narrow screens so the amount is never cut off', () => {
    const c = css('HomeApproved.css');
    const mobile = c.slice(c.indexOf('@media (max-width: 560px)'));
    expect(mobile).toContain('.home__tx-table tr { display: grid');
    expect(mobile).toContain('grid-area: amount');
    expect(mobile).toContain('.home__tx-table td { display: block');
    expect(c).toContain('.home__transactions { min-width: 0; }');
  });

  it('Obligations filter arrow sits at the inline end: right in LTR, left in RTL', () => {
    const c = css('ObligationsApproved.css');
    expect(c).toContain('background-position:left 8px center'); // RTL default
    expect(c).toContain('[dir=ltr] .ob-approved .ob-approved__select>select{background-position:right 8px center}');
    expect(c).toContain('[dir=ltr] .ob-approved .ob-approved__select--prefixed>select{background-position:right 0 center}');
  });

  it('large, negative and decimal amounts keep all their digits', () => {
    expect(formatMoney('150000.00')).toContain('150,000.00');
    expect(formatMoney('1234567890.5')).toContain('1,234,567,890.50');
    expect(formatMoney('-98765.43')).toContain('98,765.43');
    expect(formatMoney('0.05')).toContain('0.05');
  });

  it('EQFAL-UI-002: the Receivable / Payable filter is wide enough for its full label', () => {
    const c = css('ObligationsApproved.css');
    expect(c).toContain('.ob-approved .ob-approved__toolbar .ob-approved__select--direction{min-width:min(164px,100%);width:auto}');
    expect(c).not.toContain('select--direction{min-width:132px;width:auto}');
  });
});
