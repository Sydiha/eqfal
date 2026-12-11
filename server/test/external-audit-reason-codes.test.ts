import { describe, expect, it } from 'vitest';
import { PUBLIC_REASON_CODES, reason } from '../src/modules/external-audit/external-audit-package';
import { CashFlowClassificationError } from '../src/modules/accounting/cash-flow-statement';

describe('audit package public reason codes', () => {
  it('keeps approved actionable codes', () => {
    for (const code of PUBLIC_REASON_CODES) expect(reason(Object.assign(new Error('x'), { code }))).toBe(code);
    expect(reason(new CashFlowClassificationError([]))).toBe('CASH_FLOW_CLASSIFICATION_BLOCKED');
  });
  it('maps everything else (unlisted codes, db codes, plain errors, non-errors) to SECTION_UNAVAILABLE', () => {
    for (const e of [Object.assign(new Error('boom'), { code: 'ECONNRESET' }), Object.assign(new Error('x'), { code: 'INTERNAL_SECRET_DETAIL' }), Object.assign(new Error('x'), { code: '23505' }),
      new Error('select * from users'), new TypeError('t'), 'ERROR', null, undefined, { code: 42 }]) expect(reason(e)).toBe('SECTION_UNAVAILABLE');
  });
});
