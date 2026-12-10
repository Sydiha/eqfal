/**
 * Risk levels for granting authority (owner decision 2026-10-15). Single source for the administration UI warnings;
 * served by GET /access/capabilities and GET /admin/capabilities. Classification only: it never authorizes anything.
 * Grant authorization is always enforced server-side by capability, ceiling and Full Access rules.
 *   normal    - ordinary permission, no confirmation
 *   sensitive - financial approval or money/accounting-impacting action: confirm the impact
 *   critical  - closing/reopening, posting, or high-impact access administration: prominent warning + explicit confirmation
 * Full Access (a role, not a capability) always gets the strongest warning in the UI.
 */
export type CapabilitySensitivity = 'normal' | 'sensitive' | 'critical';

const CRITICAL = new Set([
  'access.full_access.grant',
  'access.manage',
  'access.membership.role.assign',
  'access.user.password.reset',
  'access.role.capability.grant',
  'accounting.journal.post',
  'accounting.journal.reverse',
  'annual_close.package.finalize',
  'bank.reconciliation.settings',
  'company.create',
  'correction.approve',
  'correction.post',
  'restatement.approve',
  'company.status.edit',
  'fiscal_year.close',
  'monthly_close.close',
  'monthly_close.reopen',
  'partner.transaction.post',
  'partner.transaction.reverse',
  'related_party.transaction.post',
  'related_party.transaction.reverse',
  'personal_payment.reimburse',
  'personal_payment.review',
  'external_audit.grant.manage',
  'employee_cost.salary.view',
  'employee_salary_advance.view',
  'employee_salary_advance.issue',
  'employee_salary_advance.cancel',
  'payroll.view',
  'payroll.edit',
  'payroll.accounting.mapping.view',
  'payroll.accounting.preview',
  'payroll.accounting.post',
  'payroll.settlement.create',
  'payroll.settlement.exception.approve',
  'periodic_adjustment.post',
  'source_authority.activate',
  'source_authority.manage',
  'source_authority.supplement_approve',
  'source_authority.supplement_manage',
  'source_authority.view',
  'vat.close',
  'vat.reopen',
]);

const SENSITIVE_EXACT = new Set([
  'access.membership.create',
  'access.membership.status.edit',
  'access.role.capability.revoke',
  'access.role.create',
  'accounting.chart.create',
  'accounting.chart.edit',
  'accounting.journal.create',
  'accounting.journal.edit',
  'asset.dispose',
  'bank.reconcile',
  'bank.statement.confirm',
  'fiscal_year.carryforward.prepare',
  'fiscal_year.create',
  'fiscal_year.edit',
  'fiscal_year.monthly_close_policy.manage',
  'invoice.cancel',
  'opening_balance.exception.accept',
  'document.delete',
  'invoice.delete',
  'accounting.journal.delete',
  'periodic_adjustment.delete',
  'bank.import.delete',
  'counterparty.delete',
  'partner.delete',
  'obligation.cancel',
  'obligation.confirm',
  'obligation.settle',
  'obligation.settlement.create',
  'obligation.settlement.remove',
  'partner.ownership.confirm',
  'partner.transaction.create',
  'related_party.transaction.create',
  'related_party.manage',
  'related_party.reconcile',
  'correction.create',
  'correction.assess',
  'correction.addendum',
  'restatement.create',
  'payment.settle',
  'personal_payment.create',
  'personal_payment.submit',
  'employee_cost.create',
  'employee_cost.correct',
  'employee_cost.approve',
  'employee_cost.payment.allocate',
  'employee_cost.payment.reverse',
  'employee_cost.payment.view',
  'employee.manage',
  'employee_salary_advance.create',
  'employee_salary_advance.approve',
  'employee_salary_advance.mapping.manage',
]);

export function capabilitySensitivity(id: string): CapabilitySensitivity {
  if (CRITICAL.has(id)) return 'critical';
  if (SENSITIVE_EXACT.has(id) || /\.(approve|adjust_approve)$/.test(id) || id.endsWith('.manage')) return 'sensitive';
  return 'normal';
}

export function sensitivityMap(ids: readonly string[]): Record<string, Exclude<CapabilitySensitivity, 'normal'>> {
  const out: Record<string, Exclude<CapabilitySensitivity, 'normal'>> = {};
  for (const id of ids) {
    const level = capabilitySensitivity(id);
    if (level !== 'normal') out[id] = level;
  }
  return out;
}
