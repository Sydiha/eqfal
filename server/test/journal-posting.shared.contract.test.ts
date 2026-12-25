import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const accounting=readFileSync(new URL('../src/modules/accounting/accounting.router.ts',import.meta.url),'utf8');
const opening=readFileSync(new URL('../src/modules/opening-balances/opening-balances.router.ts',import.meta.url),'utf8');
const shared=readFileSync(new URL('../src/modules/accounting/journal-posting.ts',import.meta.url),'utf8');

describe('shared journal posting contract',()=>{
  it('normal accounting and opening-balance approval share one posting invariant',()=>{
    expect(accounting).toMatch(/postJournalInTransaction\(client,\s*companyId,\s*actor,\s*id\)/);
    expect(opening).toMatch(/postJournalInTransaction\(c,\s*companyId,\s*actor,\s*journal\.id,\s*\{\s*openingBalanceReviewId:\s*review\.id\s*\}\)/);
    expect(shared).toContain('Opening balance date must equal fiscal year start');
    expect(shared).toMatch(/assertAccountingDateWritable\(companyId,\s*journal\.accounting_date,\s*client\)/);
    expect(shared).toContain('A posted journal requires at least two lines');
    expect(shared).toContain('Inactive accounts cannot receive postings');
    expect(shared).toContain('Journal is not balanced');
    expect(shared).toContain('Journal total must match the operational source amount');
    expect(shared).toContain('enforceVatRecognition');
    expect(shared).toContain("action: 'journal.post'");
  });

  it('blocks future-dated manual standard journals before period checks, posting, or audit',()=>{
    const futureGuard="if (journal.accounting_date > today)";
    expect(shared).toContain("journal.entry_type === 'standard' && !journal.source_type && !journal.source_id");
    expect(shared).toContain('SELECT ${OPERATIONAL_TODAY_SQL}::text AS today');
    expect(shared).toContain(futureGuard);
    expect(shared).toContain("Manual journal accounting date is in the future");
    expect(shared.indexOf(futureGuard)).toBeLessThan(shared.indexOf('assertAccountingDateWritable(companyId, journal.accounting_date, client)'));
    expect(shared.indexOf(futureGuard)).toBeLessThan(shared.indexOf("UPDATE journal_entries SET status='posted'"));
    expect(shared.indexOf(futureGuard)).toBeLessThan(shared.indexOf("action: 'journal.post'"));
  });

  it('opening approval no longer directly posts a journal',()=>{
    const approve=opening.slice(opening.indexOf('async approve('),opening.indexOf('\n}\n\nconst service'));
    expect(approve).not.toContain("UPDATE journal_entries SET status='posted'");
    expect(approve).not.toContain('assertAccountingDateWritable');
    expect(approve).not.toContain('Journal is not balanced');
  });
});
