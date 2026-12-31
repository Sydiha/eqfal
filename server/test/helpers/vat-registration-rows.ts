/**
 * Mocked reads of the VAT registration history (vat-ledger-integrity.ts loadVatSegments, vat-period-coverage.ts). Several profiles share the time: each one ends where the
 * next begins (15 February 2026). Without profiles the company has no registration, so ledger integrity does not apply. The real queries are tested on PostgreSQL.
 */
export function vatRegistrationRows(sql: string, profiles: ReadonlyArray<Record<string, unknown> | null> = [], companyId?: unknown): Record<string, unknown>[] | null {
  const text = sql.replace(/\s+/g, ' ');
  if (text.startsWith('SELECT from_date::text "start",to_date::text "end" FROM ledger_source_authority') || text.startsWith('SELECT MIN(start_date)::text "start" FROM fiscal_years')) return [];
  if (text.startsWith('SELECT period_start::text s,period_end::text e FROM vat_periods')) return [{ s: '2026-01-01', e: '2026-03-31' }];
  if (!text.startsWith('SELECT vat_status,effective_from::text f')) return null;
  return profiles.flatMap((p, i) => p && (companyId === undefined || p['company_id'] === undefined || p['company_id'] === companyId) ? [{
    vat_status: p['vat_status'], f: i === 0 ? '2020-01-01' : '2026-02-15', t: i < profiles.length - 1 ? '2026-02-14' : null, reg: p['vat_registered_from'], dereg: p['vat_deregistered_from'] ?? null,
    frequency: p['vat_filing_frequency'], number: p['vat_registration_number'] ?? '300000000000003',
  }] : []);
}
