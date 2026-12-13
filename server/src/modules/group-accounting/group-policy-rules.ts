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

/**
 * Schema 2 (Batch 2A) corrects the Batch 1 matrix; Batch 1 ("legacy", no `policy_schema` key) versions stay readable and untouched, but a legacy policy cannot drive the acquisition engine.
 *  - NCI measurement is NOT a group policy: under IFRS 3.19 it is chosen per acquisition (recorded on the acquisition measurement); IFRS for SMEs allows the proportionate share only.
 *  - Goodwill subsequent treatment is fixed by the framework (IFRS: impairment only; SMEs: amortisation), kept here only as a recorded, validated fact.
 *  - Deferred tax on fair-value adjustments is mandatory where IAS 12 / SMEs Section 29 apply; the policy records only whether the accountant concluded that it applies.
 *  - The IFRS for SMEs edition is decided per ACQUISITION date from the third-edition initial application date (SMEs 2025 transition A21/A22).
 */
export const POLICY_MATRIX_V2: Record<PolicyFramework, Record<string, readonly string[]>> = {
  IFRS: {
    policy_schema: ['2'],
    goodwill_subsequent: ['impairment_only'],
    unrealized_profit_method: ['manual_evidenced'],
    deferred_tax_applicability: ['applies_evidenced', 'not_applicable_evidenced'],
    common_control_treatment: ['unsupported'],
    investment_entity_treatment: ['unsupported'],
  },
  'IFRS for SMEs': {
    policy_schema: ['2'],
    goodwill_subsequent: ['amortise_over_useful_life'],
    unrealized_profit_method: ['manual_evidenced'],
    deferred_tax_applicability: ['applies_evidenced', 'not_applicable_evidenced'],
    common_control_treatment: ['unsupported'],
    investment_entity_treatment: ['unsupported'],
    smes_third_edition_application_date: [],
  },
};
/** Fields validated by pattern instead of an enumerated list. */
const PATTERN_FIELDS: Record<string, RegExp> = { smes_third_edition_application_date: /^(?:not_applied|\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/ };
export const isPolicyV2 = (policy: unknown) => !!policy && typeof policy === 'object' && (policy as Record<string, unknown>)['policy_schema'] === '2';

export type PolicyIssue = { field: string; code: 'POLICY_FIELD_MISSING' | 'POLICY_FIELD_UNKNOWN' | 'POLICY_VALUE_NOT_ALLOWED' | 'POLICY_FRAMEWORK_UNSUPPORTED' };

/** Returns every problem found; an empty list means the policy is structurally valid for the framework (not that it is correct accounting). */
export function validatePolicy(framework: string, policy: unknown): PolicyIssue[] {
  if (!(POLICY_FRAMEWORKS as readonly string[]).includes(framework)) return [{ field: 'framework', code: 'POLICY_FRAMEWORK_UNSUPPORTED' }];
  const rules = isPolicyV2(policy) ? POLICY_MATRIX_V2[framework as PolicyFramework] : POLICY_MATRIX[framework as PolicyFramework];
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return [{ field: 'policy', code: 'POLICY_FIELD_MISSING' }];
  const p = policy as Record<string, unknown>;
  const issues: PolicyIssue[] = [];
  for (const k of Object.keys(p)) if (!(k in rules)) issues.push({ field: k, code: 'POLICY_FIELD_UNKNOWN' });
  for (const [k, allowed] of Object.entries(rules)) {
    if (!(k in p)) issues.push({ field: k, code: 'POLICY_FIELD_MISSING' });
    else if (typeof p[k] !== 'string' || !(PATTERN_FIELDS[k] ? PATTERN_FIELDS[k]!.test(p[k] as string) : allowed.includes(p[k] as string))) issues.push({ field: k, code: 'POLICY_VALUE_NOT_ALLOWED' });
  }
  return issues;
}

/** Policy values that mean "the scenario is not supported": a version carrying one can be stored for the record but never lets a run proceed. */
export const UNSUPPORTED_VALUE = 'unsupported';
