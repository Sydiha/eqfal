import { afterAll, beforeAll, describe, it } from 'vitest';
import { agree } from './helpers/detect';
import { startHarness } from './helpers/http-pg';
import { reply as ok, vatCompany, type Reply, type VatCompany } from './helpers/vat-company';

/**
 * One test for every confirmed defect, written as the correct behaviour. A defect that is not fixed yet is marked `it.fails`: it does not stop other work, and it turns red on the
 * day the defect is fixed, which is when `it.fails` becomes `it` (see docs/DEFECT_DETECTION.md). Requires a disposable DATABASE_URL.
 */
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('confirmed defects (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>, co: VatCompany;
  let invoice = '', collected = '', custody = '', spent = '', plain = '', plainSettlement = '', funded = '';
  const reason = { reason: 'Entered by mistake' };
  beforeAll(async () => {
    h = await startHarness(); co = await vatCompany(h, 'defects', { liveFrom: '2024-01-01' }); await co.workAs('finance_manager'); const { a, req } = co;
    const matchOf = async (tx: string) => (await h.q<{ id: string }>('SELECT id FROM bank_transaction_matches WHERE bank_transaction_id=$1', [tx]))[0]!.id;
    invoice = (await co.sale(1000, '2025-01-02')).id; const receipt = await co.bankLine('2025-01-10', '500.00'); ok(await req('POST', `/bank-transactions/${receipt}/match`, { document_id: invoice }));
    const s = ok(await req('POST', `/documents/${invoice}/settlements`, { bank_transaction_id: receipt, amount: '500.00' })); collected = (s.settlement ?? s).id;
    await co.journal('2025-01-10', [[a.bank, '500.00', '0'], [a.ar, '0', '500.00']], { source_type: 'document_settlement', source_id: collected });
    const open = async () => {
      const out = await co.bankLine('2025-01-12', '-2000.00'), id = ok(await req('POST', '/custodies', { bank_transaction_id: out, purpose: 'site', recipient_user_id: co.holder.id })).custody.id as string;
      await co.journal('2025-01-12', [[a.custody, '2000.00', '0'], [a.bank, '0', '2000.00']], { source_type: 'custody_funding', source_id: await matchOf(out) }); return id;
    };
    custody = await open(); funded = await open();
    const bill = await co.doc('expense', '575.00', '2025-01-15'); ok(await co.review(bill, '2025-01-15', '500.00', '75.00', 'fully_recoverable', '75.00'), 200);
    spent = ok(await req('POST', `/custodies/${custody}/documents`, { document_id: bill, amount: '575.00' })).allocations.find((x: { document_id: string }) => x.document_id === bill).id;
    await co.journal('2025-01-15', [[a.expense, '500.00', '0'], [a.vatIn, '75.00', '0'], [a.custody, '0', '575.00']], { source_type: 'custody_allocation', source_id: spent });
    plain = ok(await req('POST', '/obligations', { direction: 'payable', counterparty_id: co.supplier, original_amount: '300.00', recognized_on: '2025-01-05', verification_status: 'confirmed', source_type: 'manual' })).id;
    await co.journal('2025-01-05', [[a.expense, '300.00', '0'], [a.ap, '0', '300.00']], { source_type: 'obligation', source_id: plain });
    const p = ok(await req('POST', `/obligations/${plain}/settlements`, { bank_transaction_id: await co.bankLine('2025-01-22', '-300.00'), amount: '300.00' })); plainSettlement = (p.settlement ?? p).id;
    await co.journal('2025-01-22', [[a.ap, '300.00', '0'], [a.bank, '0', '300.00']], { source_type: 'obligation_settlement', source_id: plainSettlement });
  });
  afterAll(() => h.close());

  /** A posted source must be refused with 409, so that the screen can say why. */
  const refusedAsConflict = async (operation: string, call: () => Promise<Reply>) => { const r = await call(); agree(operation, 409, r.status === 409 ? 409 : `${r.status} ${JSON.stringify(r.json)}`); };

  /** Also a stable code for the localized text, and no trace of the refused request: the record, its posted entry and the audit log stay as they were. */
  const refusedAndKept = async (operation: string, url: string, code: string, table: string, id: string) => {
    const state = async () => (await h.q<{ state: string }>(`SELECT json_build_object('record', (SELECT row_to_json(t) FROM ${table} t WHERE id=$1), 'entry', (SELECT status FROM journal_entries WHERE source_id=$1), 'audit', (SELECT count(*) FROM audit_log WHERE company_id=$2))::text AS state`, [id, co.id]))[0]!.state;
    const before = await state(); agree(`${operation}: the record exists before`, true, JSON.parse(before).record !== null);
    const r = await co.req('DELETE', url, reason);
    agree(operation, `409 ${code}`, `${r.status} ${r.json?.code ?? JSON.stringify(r.json)}`); agree(`${operation}: nothing changed`, before, await state());
  };

  it('D-01 delete a settlement whose entry is posted', () => refusedAndKept('DELETE /documents/:id/settlements/:id', `/documents/${invoice}/settlements/${collected}`, 'SETTLEMENT_JOURNAL_POSTED', 'document_settlements', collected));
  it('D-02 remove a document from a custody after its entry is posted', () => refusedAndKept('DELETE /custodies/:id/documents/:id', `/custodies/${custody}/documents/${spent}`, 'CUSTODY_ALLOCATION_JOURNAL_POSTED', 'custody_document_allocations', spent));
  // The neighbours of these two routes already answer as they should.
  it('delete a custody whose funding is posted', () => refusedAsConflict('DELETE /custodies/:id/funding', () => co.req('DELETE', `/custodies/${funded}/funding`, reason)));
  it('delete a settlement of an obligation without a document after its entry is posted', () => refusedAsConflict('DELETE /obligations/:id/settlements/:id', () => co.req('DELETE', `/obligations/${plain}/settlements/${plainSettlement}`, reason)));
});
