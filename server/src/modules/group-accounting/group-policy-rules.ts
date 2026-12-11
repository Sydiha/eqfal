/**
 * Framework-specific VALIDATION of accounting policy versions. This module never chooses a policy: it only decides which values a version may carry
 * for a framework. Every choice is made by the accountant and recorded as an approved version; an unknown, missing or unsupported value is rejected.
 *
 * ACCOUNTANT CONFIRMATION REQUIRED: the allowed-value matrix below is a product guard-rail drafted from IFRS 3 / IFRS 10 / IFRS for SMEs sections 9, 19 and 22.
 * It must be confirmed (or corrected) by the group's accountant before the first policy is approved. A change here is a code change reviewed like any other.
 */
export const POLICY_FRAMEWORKS = ['IFRS', 'IFRS for SMEs'] as const;
export type PolicyFramework = (typeof POLICY_FRAMEWORKS)[number];

export const POLICY_MATRIX: Record<PolicyFramework, Record<string, readonly string[]>> = {
  IFRS: {
    nci_measurement: ['fair_value', 'proportionate_share_of_net_assets'],
    goodwill_subsequent: ['impairment_only'],
    unrealized_profit_method: ['manual_evidenced'],
    deferred_tax_on_eliminations: ['recognise_with_evidence', 'not_applicable_with_evidence'],
    common_control_treatment: ['unsupported'],
    investment_entity_treatment: ['unsupported'],
  },
  'IFRS for SMEs': {
    nci_measurement: ['proportionate_share_of_net_assets'],
    goodwill_subsequent: ['amortise_over_useful_life'],
    unrealized_profit_method: ['manual_evidenced'],
    deferred_tax_on_eliminations: ['recognise_with_evidence', 'not_applicable_with_evidence'],
    common_control_treatment: ['unsupported'],
    investment_entity_treatment: ['unsupported'],
  },
};

export type PolicyIssue = { field: string; code: 'POLICY_FIELD_MISSING' | 'POLICY_FIELD_UNKNOWN' | 'POLICY_VALUE_NOT_ALLOWED' | 'POLICY_FRAMEWORK_UNSUPPORTED' };

/** Returns every problem found; an empty list means the policy is structurally valid for the framework (not that it is correct accounting). */
export function validatePolicy(framework: string, policy: unknown): PolicyIssue[] {
  if (!(POLICY_FRAMEWORKS as readonly string[]).includes(framework)) return [{ field: 'framework', code: 'POLICY_FRAMEWORK_UNSUPPORTED' }];
  const rules = POLICY_MATRIX[framework as PolicyFramework];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return [{ field: 'policy', code: 'POLICY_FIELD_MISSING' }];
  const p = policy as Record<string, unknown>;
  const issues: PolicyIssue[] = [];
  for (const k of Object.keys(p)) if (!(k in rules)) issues.push({ field: k, code: 'POLICY_FIELD_UNKNOWN' });
  for (const [k, allowed] of Object.entries(rules)) {
    if (!(k in p)) issues.push({ field: k, code: 'POLICY_FIELD_MISSING' });
    else if (typeof p[k] !== 'string' || !allowed.includes(p[k] as string)) issues.push({ field: k, code: 'POLICY_VALUE_NOT_ALLOWED' });
  }
  return issues;
}

/** Policy values that mean "the scenario is not supported": a version carrying one can be stored for the record but never lets a run proceed. */
export const UNSUPPORTED_VALUE = 'unsupported';
