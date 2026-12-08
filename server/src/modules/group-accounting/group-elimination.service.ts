import { Pool, PoolClient } from 'pg';
import { cents, money } from '../accounting/cutover-supplements';
import { RELATED_PARTY_TYPES, relatedMappingKey } from '../accounting/related-party-posting';
import { GroupAccess, gErr, tx } from './group.access';

type Runner = Pick<Pool | PoolClient, 'query'>;
type Member = { company_id: string; group_company_id: string };

/** Which elimination each related-party mapping pair feeds. A holds the receivable / income side, B the payable / distribution side. No treatment beyond "remove the matched reciprocal balance" is encoded. */
const PAIRS = [
  { type: 'intercompany_loan', a: 'loan_receivable', b: 'loan_payable', window: 'as_of', aSign: 1n, bSign: -1n, category: 'intercompany_loan' },
  { type: 'intercompany_balance', a: 'current_receivable', b: 'current_payable', window: 'as_of', aSign: 1n, bSign: -1n, category: 'intercompany_balance' },
  { type: 'intercompany_dividend', a: 'dividend_income', b: 'distribution', window: 'period', aSign: -1n, bSign: 1n, category: 'intercompany_dividend' },
] as const;
export const ELIMINATION_COVERAGE = {
  source: 'related_party_module_ledger_journals',
  covered: ['intercompany_loan', 'intercompany_balance', 'intercompany_dividend'],
  not_covered: ['intercompany_revenue_expense', 'unrealized_profit', 'investment_equity_elimination', 'acquisition_goodwill_nci', 'balances_not_recorded_through_related_party_module'],
  note: 'Items not covered need an evidenced manual group adjustment decided by the accountant.',
};

const KEY_VALUES = RELATED_PARTY_TYPES.map((t) => `('${t}','${relatedMappingKey(t)}')`).join(',');

export class GroupEliminationService {
  readonly access: GroupAccess;
  constructor(private readonly db: Pool) { this.access = new GroupAccess(db); }

  /** Net ledger movement (debit - credit) on the account mapped to each key, from the journals of the party's posted (and reversed) transactions only. */
  private async ledger(r: Runner, companyId: string, partyId: string, from: string, to: string) {
    const rows = (await r.query<{ mapping_key: string; account_id: string; dr: string; cr: string; txns: number }>(
      `SELECT k.key mapping_key, m.account_id, COALESCE(SUM(l.debit),0)::text dr, COALESCE(SUM(l.credit),0)::text cr, COUNT(DISTINCT t.id)::int txns
         FROM related_party_account_mappings m
         JOIN (VALUES ${KEY_VALUES}) k(tt,key) ON k.key = m.mapping_key
         JOIN related_party_transactions t ON t.company_id = m.company_id AND t.related_party_id = m.related_party_id AND t.transaction_type = k.tt AND t.status IN ('posted','reversed')
         JOIN journal_entries j ON j.company_id = t.company_id AND j.id IN (t.journal_entry_id, t.reversal_journal_id) AND j.status = 'posted' AND j.accounting_date BETWEEN $3::date AND $4::date
         JOIN journal_lines l ON l.journal_entry_id = j.id AND l.company_id = t.company_id AND l.account_id = m.account_id
        WHERE m.company_id = $1 AND m.related_party_id = $2 GROUP BY k.key, m.account_id`, [companyId, partyId, from, to])).rows;
    return new Map(rows.map((x) => [x.mapping_key, { account_id: x.account_id, net: cents(x.dr) - cents(x.cr), txns: x.txns }]));
  }

  private async mappedAccount(r: Runner, companyId: string, partyId: string | null, key: string) {
    if (!partyId) return null;
    return (await r.query<{ account_id: string }>('SELECT account_id FROM related_party_account_mappings WHERE company_id=$1 AND related_party_id=$2 AND mapping_key=$3', [companyId, partyId, key])).rows[0]?.account_id ?? null;
  }
  private async groupAccount(r: Runner, groupId: string, companyId: string, accountId: string | null) {
    if (!accountId) return null;
    return (await r.query<{ group_account_id: string }>('SELECT group_account_id FROM group_account_mappings WHERE group_id=$1 AND company_id=$2 AND company_account_id=$3', [groupId, companyId, accountId])).rows[0]?.group_account_id ?? null;
  }

  /** True when any member holds a related-party record pointing at another member (then every member's related_party.view is required). */
  async hasIntercompanyParties(r: Runner, companyIds: string[]) {
    return (await r.query('SELECT 1 FROM related_parties WHERE company_id = ANY($1::uuid[]) AND linked_company_id = ANY($1::uuid[]) LIMIT 1', [companyIds])).rows.length > 0;
  }

  /** Number of posted/reversed related-party transactions between members dated inside the period (drives the cash-flow block). */
  async periodTransactionCount(r: Runner, companyIds: string[], start: string, end: string) {
    return Number((await r.query<{ n: string }>(
      `SELECT COUNT(*)::text n FROM related_party_transactions t JOIN related_parties p ON p.id = t.related_party_id AND p.company_id = t.company_id
        WHERE t.company_id = ANY($1::uuid[]) AND p.linked_company_id = ANY($1::uuid[]) AND t.status IN ('posted','reversed') AND t.transaction_date BETWEEN $2::date AND $3::date`, [companyIds, start, end])).rows[0]!.n);
  }

  /** Builds and stores the proposals of a freshly captured run (same snapshot transaction). Pure evidence: nothing is posted or applied. */
  async generate(c: PoolClient, groupId: string, runId: string, members: Member[], start: string, end: string, captured: Array<{ company_id: string; company_account_id: string; debit: string; credit: string }>) {
    const signed = (company: string, account: string | null) => (account ? captured.filter((b) => b.company_id === company && b.company_account_id === account).reduce((t, b) => t + cents(b.debit) - cents(b.credit), 0n) : 0n);
    const ids = members.map((m) => m.company_id);
    const parties = (await c.query<{ id: string; company_id: string; linked_company_id: string }>(
      'SELECT id, company_id, linked_company_id FROM related_parties WHERE company_id = ANY($1::uuid[]) AND linked_company_id = ANY($1::uuid[])', [ids])).rows;
    const party = (x: string, y: string) => parties.find((p) => p.company_id === x && p.linked_company_id === y);
    let created = 0;
    for (const x of ids) for (const y of ids) {
      if (x === y) continue;
      const pxy = party(x, y), pyx = party(y, x);
      if (!pxy && !pyx) continue;
      for (const spec of PAIRS) {
        const from = spec.window === 'as_of' ? '1900-01-01' : start;
        const lx = pxy ? await this.ledger(c, x, pxy.id, from, end) : new Map();
        const ly = pyx ? await this.ledger(c, y, pyx.id, from, end) : new Map();
        const rawA = (lx.get(spec.a)?.net ?? 0n) * spec.aSign, rawB = (ly.get(spec.b)?.net ?? 0n) * spec.bSign;
        if (rawA === 0n && rawB === 0n) continue;
        const accA = await this.mappedAccount(c, x, pxy?.id ?? null, spec.a), accB = await this.mappedAccount(c, y, pyx?.id ?? null, spec.b);
        const gA = await this.groupAccount(c, groupId, x, accA), gB = await this.groupAccount(c, groupId, y, accB);
        const blockers: string[] = [];
        if (!pxy || !pyx) blockers.push('RECIPROCAL_PARTY_MISSING');
        if (!gA || !gB) blockers.push('GROUP_ACCOUNT_UNMAPPED');
        if (rawA < 0n || rawB < 0n) blockers.push('NEGATIVE_LEDGER_BALANCE');
        // The related-party figure must be provable against the captured fiscal-year trial balance of the mapped account (opening balances and prior-year activity included).
        const capA = signed(x, accA) * spec.aSign, capB = signed(y, accB) * spec.bSign;
        if ((pxy && rawA !== capA) || (pyx && rawB !== capB)) blockers.push('NOT_PROVEN_AGAINST_CAPTURED_BALANCE');
        const a = rawA < 0n ? 0n : rawA, b = rawB < 0n ? 0n : rawB;
        const status = blockers.length === 0 && a === b && a > 0n ? 'proposed' : 'unresolved';
        const evidence = { as_of: end, window: spec.window, window_from: from, source: ELIMINATION_COVERAGE.source,
          captured_balance_a: money(capA), captured_balance_b: money(capB),
          company_a: { company_id: x, related_party_id: pxy?.id ?? null, mapping_key: spec.a, company_account_id: accA, ledger_amount: money(rawA), transactions: lx.get(spec.a)?.txns ?? 0 },
          company_b: { company_id: y, related_party_id: pyx?.id ?? null, mapping_key: spec.b, company_account_id: accB, ledger_amount: money(rawB), transactions: ly.get(spec.b)?.txns ?? 0 } };
        await c.query(
          `INSERT INTO group_elimination_proposals(group_id,run_id,elimination_type,company_a_id,company_b_id,source_key,amount_a,amount_b,group_account_a_id,group_account_b_id,evidence,blockers,status)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [groupId, runId, spec.type, x, y, `${spec.type}|${x}|${y}`, money(a), money(b), gA, gB, JSON.stringify(evidence), JSON.stringify(blockers), status]);
        created++;
      }
    }
    return created;
  }

  async list(user: string, groupId: string, runId: string, r: Runner = this.db) {
    const rows = (await r.query(
      `SELECT p.id, p.elimination_type, p.company_a_id, ca.name company_a_name, p.company_b_id, cb.name company_b_name, p.amount_a::text, p.amount_b::text, p.difference::text,
              p.group_account_a_id, p.group_account_b_id, p.evidence, p.blockers, p.status, p.adjustment_journal_id, p.decided_at, p.decision_reason, p.evidence_reference, p.version
         FROM group_elimination_proposals p JOIN companies ca ON ca.id = p.company_a_id JOIN companies cb ON cb.id = p.company_b_id
        WHERE p.run_id = $1 AND p.group_id = $2 ORDER BY p.elimination_type, p.source_key`, [runId, groupId])).rows;
    const open = rows.filter((p) => p.status === 'proposed' || p.status === 'unresolved');
    return {
      coverage: ELIMINATION_COVERAGE, proposals: rows,
      summary: { total: rows.length, open: open.length, applied: rows.filter((p) => p.status === 'applied').length, dismissed: rows.filter((p) => p.status === 'dismissed').length,
        unresolved_difference_total: money(open.reduce((t, p) => t + (cents(p.difference) < 0n ? -cents(p.difference) : cents(p.difference)), 0n)) },
    };
  }

  /** Apply = create the approved group adjustment journal for a matched proposal; dismiss = record the accountant's reasoned decision not to eliminate. Both need evidence. */
  async decide(user: string, groupId: string, runId: string, proposalId: string, version: number, action: 'apply' | 'dismiss', reason: string, evidence: string,
    assertAccess: (c: PoolClient) => Promise<{ status: string }>) {
    return tx(this.db, async (c) => {
      await this.access.requireGroup(user, groupId, 'group.elimination.decide', c);
      if (action === 'apply') await this.access.requireGroup(user, groupId, 'group.adjustment.approve', c);
      const run = await assertAccess(c);
      if (run.status !== 'draft') throw gErr(409, 'GROUP_RUN_NOT_DRAFT', 'Eliminations can only be decided on a draft run');
      const p = (await c.query<{ id: string; status: string; version: number; elimination_type: string; amount_a: string; amount_b: string; difference: string; group_account_a_id: string | null; group_account_b_id: string | null; evidence: Record<string, unknown> }>(
        'SELECT id,status,version,elimination_type,amount_a::text,amount_b::text,difference::text,group_account_a_id,group_account_b_id,evidence FROM group_elimination_proposals WHERE id=$1 AND run_id=$2 AND group_id=$3 FOR UPDATE', [proposalId, runId, groupId])).rows[0];
      if (!p) throw gErr(404, 'GROUP_ELIMINATION_NOT_FOUND', 'Elimination proposal not found');
      if (!['proposed', 'unresolved'].includes(p.status) || p.version !== version) throw gErr(409, 'GROUP_VERSION_CONFLICT', 'Only the current open proposal can be decided');
      if (action === 'dismiss') {
        await c.query("UPDATE group_elimination_proposals SET status='dismissed',decided_by=$2,decided_at=NOW(),decision_reason=$3,evidence_reference=$4,version=version+1 WHERE id=$1", [p.id, user, reason, evidence]);
        await this.access.audit(c, groupId, user, 'group.elimination.dismissed', 'group_elimination_proposal', p.id, { status: p.status }, { status: 'dismissed', difference: p.difference }, reason);
        return { id: p.id, status: 'dismissed' };
      }
      if (p.status !== 'proposed' || cents(p.difference) !== 0n || !p.group_account_a_id || !p.group_account_b_id) throw gErr(409, 'GROUP_ELIMINATION_NOT_MATCHED', 'Only a fully matched, mapped proposal can be applied; resolve the difference first');
      // Re-prove at apply time: the ledger amounts must equal the signed captured trial-balance balances of the mapped accounts.
      const pspec = PAIRS.find((s) => s.type === p.elimination_type)!;
      const ev = p.evidence as { company_a: { company_id: string; company_account_id: string; ledger_amount: string }; company_b: { company_id: string; company_account_id: string; ledger_amount: string } };
      const rows = (await c.query<{ company_id: string; company_account_id: string; debit: string; credit: string }>('SELECT company_id, company_account_id, debit::text, credit::text FROM group_run_balances WHERE run_id=$1', [runId])).rows;
      const cap = (side: { company_id: string; company_account_id: string }, sign: bigint) => rows.filter((r) => r.company_id === side.company_id && r.company_account_id === side.company_account_id).reduce((t, r) => t + cents(r.debit) - cents(r.credit), 0n) * sign;
      if (cap(ev.company_a, pspec.aSign) !== cents(ev.company_a.ledger_amount) || cap(ev.company_b, pspec.bSign) !== cents(ev.company_b.ledger_amount)) throw gErr(409, 'GROUP_ELIMINATION_NOT_PROVEN', 'The proposal cannot be proven against the captured trial balances');
      const amount = p.amount_a;
      // Remove the reciprocal pair: B's payable/distribution is debited, A's receivable/income credited (dividends: income debited, distribution credited).
      const spec = PAIRS.find((s) => s.type === p.elimination_type)!;
      const lines = spec.type === 'intercompany_dividend'
        ? [{ acc: p.group_account_a_id, debit: amount, credit: '0.00' }, { acc: p.group_account_b_id, debit: '0.00', credit: amount }]
        : [{ acc: p.group_account_b_id, debit: amount, credit: '0.00' }, { acc: p.group_account_a_id, debit: '0.00', credit: amount }];
      const no = Number((await c.query<{ n: string }>('SELECT (COALESCE(MAX(journal_no),0)+1)::text n FROM group_adjustment_journals WHERE run_id=$1', [runId])).rows[0]!.n);
      const j = (await c.query<{ id: string }>('INSERT INTO group_adjustment_journals(group_id,run_id,journal_no,category,description,reason,evidence_reference,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [groupId, runId, no, spec.category, `Elimination ${p.elimination_type} ${amount}`, reason, evidence, user])).rows[0]!;
      let seq = 1;
      for (const l of lines) await c.query('INSERT INTO group_adjustment_lines(journal_id,run_id,group_account_id,debit,credit,memo,sequence) VALUES($1,$2,$3,$4,$5,$6,$7)', [j.id, runId, l.acc, l.debit, l.credit, `proposal ${p.id}`, seq++]);
      await c.query("UPDATE group_adjustment_journals SET status='approved',approved_by=$2,approved_at=NOW(),version=version+1 WHERE id=$1", [j.id, user]);
      await c.query("UPDATE group_elimination_proposals SET status='applied',adjustment_journal_id=$2,decided_by=$3,decided_at=NOW(),decision_reason=$4,evidence_reference=$5,version=version+1 WHERE id=$1", [p.id, j.id, user, reason, evidence]);
      await this.access.audit(c, groupId, user, 'group.elimination.applied', 'group_elimination_proposal', p.id, { status: 'proposed' }, { status: 'applied', adjustment_journal_id: j.id, amount }, reason);
      return { id: p.id, status: 'applied', adjustment_journal_id: j.id, journal_no: no };
    });
  }
}
