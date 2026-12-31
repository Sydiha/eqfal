/**
 * EQFAL-REMEDIATION-001: read-only impact report. It lists, for every company, the existing records that the later Package 1 changes (PR-2 and PR-3) will affect,
 * so that each case is known before a new control can stop it. It changes nothing: every query runs in a read-only transaction that PostgreSQL itself enforces.
 *
 *   npx tsx tools/verify/package1-impact-report.ts            Arabic summary, up to 20 records per item
 *   npx tsx tools/verify/package1-impact-report.ts --all      every record
 *   npx tsx tools/verify/package1-impact-report.ts --json     machine-readable
 *   npx tsx tools/verify/package1-impact-report.ts --company <id>   one company only
 *
 * It reads DATABASE_URL from the environment and never prints it. A listed record is not necessarily wrong: the item says what to look at.
 */
import { Pool, PoolClient } from 'pg';
import '../../server/src/db/calendar-dates';
import { CashFlowClassificationError, CashFlowStatementService } from '../../server/src/modules/accounting/cash-flow-statement';

type Row = Record<string, string | number | boolean | null>;
type Item = { key: string; pr: 'PR-1' | 'PR-2' | 'PR-3'; title: string; sql: string };
export type ImpactItem = { key: string; pr: Item['pr']; title: string; rows: Row[]; error?: string };
export type ImpactReport = { generated_at: string; companies: Array<{ id: string; name: string; items: ImpactItem[] }> };

const POSTED = (type: string, id: string, alias = 'j') => `${alias}.company_id=$1 AND ${alias}.source_type='${type}' AND ${alias}.source_id=${id} AND ${alias}.status='posted'`;
/** Accounts that hold VAT: the mapped ones plus any account that already carries a VAT line. */
const VAT_ACCOUNTS = `vat_accounts AS (
  SELECT account_id FROM invoice_account_mappings WHERE company_id=$1 AND mapping_key IN ('vat_input','vat_output')
  UNION SELECT l.account_id FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id WHERE l.company_id=$1 AND ((l.memo='VAT_INPUT' AND a.account_type='asset') OR (l.memo='VAT_OUTPUT' AND a.account_type='liability')))`;
/** Every posted journal that recognises a document. */
const DOCUMENT_JOURNALS = `document_journals AS (
  SELECT o.document_id,j.id journal_id FROM obligations o JOIN journal_entries j ON ${POSTED('obligation', 'o.id')} WHERE o.company_id=$1 AND o.document_id IS NOT NULL
  UNION ALL SELECT x.document_id,j.id FROM custody_document_allocations x JOIN journal_entries j ON ${POSTED('custody_allocation', 'x.id')} WHERE x.company_id=$1
  UNION ALL SELECT x.document_id,j.id FROM personal_payments x JOIN journal_entries j ON ${POSTED('personal_payment', 'x.id')} WHERE x.company_id=$1 AND x.document_id IS NOT NULL)`;
const REGISTERED = `(p.vat_status='registered' OR p.vat_status='deregistered')`;

const ITEMS: Item[] = [
  { key: 'months_closed_before_carryforward', pr: 'PR-1', title: 'شهور مقفلة في سنة لم تُرحَّل إليها أرصدة السنة السابقة (تحتاج إعادة تحقق بعد الترحيل)', sql: `
    SELECT m.period_start::text "بداية الشهر",f.name "السنة" FROM monthly_close_periods m JOIN fiscal_years f ON f.id=m.fiscal_year_id AND f.company_id=m.company_id
     WHERE m.company_id=$1 AND m.status='closed'
       AND NOT EXISTS(SELECT 1 FROM journal_entries o WHERE o.company_id=$1 AND o.fiscal_year_id=f.id AND o.status='posted' AND o.entry_type IN ('opening_balance','cutover_balance'))
       AND EXISTS(SELECT 1 FROM journal_entries e WHERE e.company_id=$1 AND e.status='posted' AND e.accounting_date<f.start_date) ORDER BY m.period_start` },
  { key: 'old_bank_snapshots', pr: 'PR-1', title: 'لقطات مطابقة بنكية حُفظت بفرق في سنة رُحّلت إليها الأرصدة (قد يكون الفرق من الخطأ القديم)', sql: `
    SELECT s.period_end::text "تاريخ المطابقة",b.display_name "الحساب البنكي",s.difference::text "الفرق المحفوظ",s.scope "النوع"
      FROM bank_reconciliation_snapshots s JOIN bank_accounts b ON b.id=s.bank_account_id AND b.company_id=s.company_id JOIN fiscal_years f ON f.company_id=s.company_id AND s.period_end BETWEEN f.start_date AND f.end_date
     WHERE s.company_id=$1 AND s.difference<>0 AND EXISTS(SELECT 1 FROM journal_entries o WHERE o.company_id=$1 AND o.fiscal_year_id=f.id AND o.status='posted' AND o.entry_type='opening_balance' AND o.posted_at<=s.recorded_at)
       AND EXISTS(SELECT 1 FROM journal_entries e WHERE e.company_id=$1 AND e.status='posted' AND e.accounting_date<f.start_date) ORDER BY s.period_end` },
  { key: 'disposals', pr: 'PR-2', title: 'استبعادات أصول لم يخرج فيها الأصل ومجمع إهلاكه من الدفتر بقيمتهما الصحيحة، أو لم تُرحَّل', sql: `
    WITH d AS (SELECT a.asset_number,a.name,x.disposal_date,a.acquisition_cost cost,a.acquisition_cost-x.nbv_at_disposal accumulated,x.disposal_proceeds proceeds,x.calculated_gain_loss result,j.id journal_id,c.asset_account_id,c.accumulated_depreciation_account_id
        FROM asset_disposals x JOIN fixed_assets a ON a.id=x.asset_id AND a.company_id=x.company_id JOIN asset_categories c ON c.id=a.asset_category_id AND c.company_id=a.company_id
        LEFT JOIN journal_entries j ON ${POSTED('asset_disposal', 'x.id')} WHERE x.company_id=$1),
      posted AS (SELECT d.*,(SELECT COALESCE(SUM(l.credit-l.debit),0) FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=d.journal_id AND l.account_id=d.asset_account_id) cost_out,
        (SELECT COALESCE(SUM(l.debit-l.credit),0) FROM journal_lines l WHERE l.company_id=$1 AND l.journal_entry_id=d.journal_id AND l.account_id=d.accumulated_depreciation_account_id) accumulated_out FROM d)
    SELECT asset_number "رقم الأصل",name "الأصل",disposal_date::text "التاريخ",cost::text "التكلفة",cost_out::text "ما خرج من حساب الأصل",accumulated::text "مجمع الإهلاك",accumulated_out::text "ما خرج من المجمع",proceeds::text "المتحصلات",result::text "الربح أو الخسارة",
      CASE WHEN journal_id IS NULL THEN 'غير مرحّل' WHEN asset_account_id IS NULL THEN 'فئة الأصل بلا حساب مربوط' ELSE 'القيد لا يطابق السجل' END "الحالة"
      FROM posted WHERE journal_id IS NULL OR asset_account_id IS NULL OR cost_out<>cost OR accumulated_out<>accumulated ORDER BY disposal_date,asset_number` },
  { key: 'gross_cost_assets', pr: 'PR-2', title: 'أصول تكلفتها في السجل تشمل ضريبة قابلة للخصم', sql: `
    SELECT a.asset_number "رقم الأصل",a.name "الأصل",a.status "الحالة",a.acquisition_cost::text "التكلفة في السجل",r.recoverable_vat_amount::text "الضريبة القابلة للخصم",(d.total_amount-r.recoverable_vat_amount)::text "التكلفة الصافية",
      (SELECT COUNT(*) FROM asset_depreciation_entries e WHERE e.company_id=$1 AND e.asset_id=a.id AND e.status='posted')::int "أقساط إهلاك مرحّلة"
      FROM fixed_assets a JOIN documents d ON d.id=a.source_document_id AND d.company_id=a.company_id JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id
     WHERE a.company_id=$1 AND a.status<>'cancelled' AND r.review_status='reviewed' AND r.recoverable_vat_amount>0 AND a.acquisition_cost>d.total_amount-r.recoverable_vat_amount ORDER BY a.asset_number` },
  { key: 'unclassified_cash_accounts', pr: 'PR-2', title: 'حسابات بلا تصنيف للتدفقات النقدية تستخدمها قيود نقدية (يُحدَّد تصنيفها من غرض العملية لا من رقم الحساب)', sql: `
    SELECT a.code "الحساب",COALESCE(a.name_ar,a.name) "الاسم",a.account_type "النوع",a.statement_category "التصنيف في المركز المالي",f.name "السنة",f.status "حالة السنة",COALESCE(k.status,'لا توجد') "الحزمة السنوية",j.accounting_date::text "التاريخ",j.description "البيان",
      COALESCE(j.source_type,'قيد يدوي') "المصدر",SUM(l.debit-l.credit)::numeric(18,2)::text "المبلغ (مدين موجب)",
      (SELECT string_agg(x.code||' '||COALESCE(x.name_ar,x.name)||' '||(o.debit-o.credit)::text,'، ' ORDER BY x.code) FROM journal_lines o JOIN accounts x ON x.id=o.account_id AND x.company_id=o.company_id WHERE o.company_id=$1 AND o.journal_entry_id=j.id AND o.account_id<>a.id) "بقية القيد",
      j.id::text "القيد"
      FROM accounts a JOIN journal_lines l ON l.account_id=a.id AND l.company_id=a.company_id JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id AND j.status='posted' AND j.entry_type='standard'
      JOIN fiscal_years f ON f.id=j.fiscal_year_id AND f.company_id=j.company_id LEFT JOIN annual_closing_packages k ON k.fiscal_year_id=f.id AND k.company_id=f.company_id
     WHERE a.company_id=$1 AND a.cash_flow_category='unmapped' AND a.cash_role='non_cash'
       AND EXISTS(SELECT 1 FROM journal_lines c JOIN accounts x ON x.id=c.account_id AND x.company_id=c.company_id WHERE c.company_id=$1 AND c.journal_entry_id=j.id AND x.cash_role<>'non_cash')
     GROUP BY a.id,f.id,k.status,j.id ORDER BY a.code,j.accounting_date,j.id` },
  { key: 'recognition_control_account', pr: 'PR-2', title: 'استحقاقات مرحّلة لا تظهر ذمتها كاملة على حساب ذمة (التزام للمورد، أصل غير نقدي للعميل)', sql: `
    SELECT j.accounting_date::text "التاريخ",CASE o.direction WHEN 'payable' THEN 'دائن' ELSE 'مدين' END "نوع الذمة",o.original_amount::text "المبلغ",COALESCE(c.amount,0)::text "ما وصل حساب الذمة",j.id::text "القيد"
      FROM obligations o JOIN journal_entries j ON ${POSTED('obligation', 'o.id')}
      LEFT JOIN LATERAL (SELECT SUM(CASE WHEN o.direction='payable' THEN l.credit-l.debit ELSE l.debit-l.credit END) amount FROM journal_lines l JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
        WHERE l.company_id=$1 AND l.journal_entry_id=j.id AND COALESCE(l.memo,'') NOT IN ('VAT_INPUT','VAT_OUTPUT') AND CASE WHEN o.direction='payable' THEN a.account_type='liability' ELSE a.account_type='asset' AND COALESCE(a.cash_role,'non_cash')='non_cash' END) c ON TRUE
     WHERE o.company_id=$1 AND COALESCE(c.amount,0)<>o.original_amount ORDER BY j.accounting_date` },
  { key: 'settlement_control_account', pr: 'PR-2', title: 'تسويات مرحّلة على حساب غير حساب الذمة الذي أثبته الاستحقاق', sql: `
    WITH s AS (
      SELECT o.id obligation_id,o.direction,x.amount,j.id journal_id,j.accounting_date FROM obligation_settlements x JOIN obligations o ON o.id=x.obligation_id AND o.company_id=x.company_id JOIN journal_entries j ON ${POSTED('obligation_settlement', 'x.id')} WHERE x.company_id=$1
      UNION ALL
      SELECT o.id,o.direction,x.amount,j.id,j.accounting_date FROM document_settlements x JOIN obligations o ON o.document_id=x.document_id AND o.company_id=x.company_id AND o.source_type='document' AND NOT o.is_cancelled JOIN journal_entries j ON ${POSTED('document_settlement', 'x.id')} WHERE x.company_id=$1)
    SELECT s.accounting_date::text "التاريخ",CASE s.direction WHEN 'payable' THEN 'دائن' ELSE 'مدين' END "نوع الذمة",s.amount::text "المبلغ",string_agg(DISTINCT a.code,'، ') "الحساب المستخدم",s.journal_id::text "القيد"
      FROM s JOIN journal_lines l ON l.company_id=$1 AND l.journal_entry_id=s.journal_id AND CASE WHEN s.direction='payable' THEN l.debit>0 ELSE l.credit>0 END JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
     WHERE CASE WHEN EXISTS(SELECT 1 FROM journal_entries j WHERE ${POSTED('obligation', 's.obligation_id')})
       THEN NOT EXISTS(SELECT 1 FROM journal_entries j JOIN journal_lines r ON r.journal_entry_id=j.id AND r.company_id=$1 WHERE ${POSTED('obligation', 's.obligation_id')} AND r.account_id=l.account_id AND CASE WHEN s.direction='payable' THEN r.credit>0 ELSE r.debit>0 END)
       ELSE a.account_type<>CASE WHEN s.direction='payable' THEN 'liability' ELSE 'asset' END END
     GROUP BY s.accounting_date,s.direction,s.amount,s.journal_id ORDER BY s.accounting_date` },
  { key: 'vat_accounts_unmapped', pr: 'PR-3', title: 'شركة مسجلة في الضريبة بلا ربط لحساب ضريبة المدخلات أو المخرجات', sql: `
    SELECT CASE k.key WHEN 'vat_input' THEN 'ضريبة المدخلات' ELSE 'ضريبة المخرجات' END "الحساب الناقص" FROM (VALUES ('vat_input'),('vat_output')) k(key)
     WHERE EXISTS(SELECT 1 FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.vat_status='registered') AND NOT EXISTS(SELECT 1 FROM invoice_account_mappings m WHERE m.company_id=$1 AND m.mapping_key=k.key)` },
  { key: 'vat_document_differences', pr: 'PR-3', title: 'مستندات راجعت ضريبتها، والمرحّل منها على حساب الضريبة لا يساوي الجزء المستحق بعد التسويات', sql: `
    WITH ${VAT_ACCOUNTS},${DOCUMENT_JOURNALS},expected AS (
      SELECT d.id,d.original_filename,d.document_type,r.tax_date,CASE WHEN d.document_type='sale' THEN r.vat_amount ELSE COALESCE(r.recoverable_vat_amount,0) END
        +COALESCE((SELECT SUM(CASE WHEN d.document_type='sale' THEN x.vat_amount_delta ELSE x.recoverable_vat_amount_delta END) FROM vat_adjustments x WHERE x.company_id=$1 AND x.document_vat_review_id=r.id AND x.status='applied'),0) amount
        FROM documents d JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id AND r.review_status='reviewed' WHERE d.company_id=$1 AND d.status='approved' AND d.document_type IN ('purchase','expense','sale')),
      posted AS (SELECT c.document_id,SUM(CASE WHEN d.document_type='sale' THEN l.credit-l.debit ELSE l.debit-l.credit END) amount FROM document_journals c JOIN documents d ON d.id=c.document_id JOIN journal_lines l ON l.journal_entry_id=c.journal_id AND l.company_id=$1
        WHERE l.memo IN ('VAT_INPUT','VAT_OUTPUT') OR l.account_id IN (SELECT account_id FROM vat_accounts) GROUP BY c.document_id)
    SELECT e.tax_date::text "التاريخ الضريبي",e.original_filename "المستند",CASE e.document_type WHEN 'sale' THEN 'بيع' WHEN 'purchase' THEN 'شراء' ELSE 'مصروف' END "النوع",e.amount::numeric(18,2)::text "المتوقع",COALESCE(p.amount,0)::numeric(18,2)::text "المرحّل",(e.amount-COALESCE(p.amount,0))::numeric(18,2)::text "الفرق",
      CASE WHEN NOT EXISTS(SELECT 1 FROM document_journals c WHERE c.document_id=e.id) THEN 'لا يوجد قيد مرحّل' WHEN p.amount IS NULL THEN 'القيد بلا سطر ضريبة' ELSE 'مبلغ مختلف' END "السبب",e.id::text "المعرّف"
      FROM expected e LEFT JOIN posted p ON p.document_id=e.id WHERE e.amount<>COALESCE(p.amount,0) ORDER BY e.tax_date` },
  { key: 'recognised_before_review', pr: 'PR-3', title: 'مستندات رُحّل قيد استحقاقها ولم تُراجع ضريبتها بعد (شركة مسجلة)', sql: `
    WITH ${DOCUMENT_JOURNALS} SELECT DISTINCT d.document_date::text "التاريخ",d.original_filename "المستند",d.total_amount::text "الإجمالي",d.id::text "المعرّف" FROM documents d JOIN document_journals c ON c.document_id=d.id LEFT JOIN document_vat_reviews r ON r.document_id=d.id AND r.company_id=d.company_id
     WHERE d.company_id=$1 AND d.document_type IN ('purchase','expense','sale') AND COALESCE(r.review_status,'pending')<>'reviewed'
       AND EXISTS(SELECT 1 FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.vat_status='registered' AND d.document_date>=COALESCE(p.vat_registered_from,p.effective_from) AND d.document_date BETWEEN p.effective_from AND COALESCE(p.effective_to,'infinity')) ORDER BY 1` },
  { key: 'manual_vat_journals', pr: 'PR-3', title: 'قيود يدوية على حسابات الضريبة، غير سداد الضريبة أو مقاصتها', sql: `
    WITH ${VAT_ACCOUNTS} SELECT j.accounting_date::text "التاريخ",j.description "البيان",a.code "الحساب",l.debit::text "مدين",l.credit::text "دائن",j.id::text "القيد"
      FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=l.company_id JOIN accounts a ON a.id=l.account_id AND a.company_id=l.company_id
     WHERE l.company_id=$1 AND j.status='posted' AND j.entry_type='standard' AND j.source_type IS NULL AND j.reversal_of_journal_id IS NULL AND (l.memo IN ('VAT_INPUT','VAT_OUTPUT') OR l.account_id IN (SELECT account_id FROM vat_accounts))
       AND NOT EXISTS(SELECT 1 FROM journal_entries r WHERE r.company_id=$1 AND r.reversal_of_journal_id=j.id AND r.status='posted')
       AND NOT (CASE WHEN a.account_type='asset' THEN l.credit>0 ELSE l.debit>0 END AND NOT EXISTS(SELECT 1 FROM journal_lines o JOIN accounts oa ON oa.id=o.account_id AND oa.company_id=o.company_id
         WHERE o.company_id=$1 AND o.journal_entry_id=j.id AND o.account_id NOT IN (SELECT account_id FROM vat_accounts) AND COALESCE(oa.cash_role,'non_cash')='non_cash' AND oa.account_type<>'liability')) ORDER BY j.accounting_date` },
  { key: 'vat_periods_missing', pr: 'PR-3', title: 'شهور منتهية كانت الشركة فيها مسجلة، بلا فترة ضريبية مقفلة لها إقرار مقدَّم', sql: `
    SELECT f.name "السنة",f.status "حالة السنة",m.month_start::date::text "الشهر",CASE WHEN v.id IS NULL THEN 'لا توجد فترة' WHEN v.status<>'closed' THEN 'الفترة مفتوحة' WHEN r.id IS NULL THEN 'لا يوجد إقرار' ELSE 'الإقرار غير مقدَّم' END "الناقص"
      FROM fiscal_years f CROSS JOIN LATERAL generate_series(date_trunc('month',f.start_date::timestamp),f.end_date::timestamp,interval '1 month') m(month_start)
      JOIN company_accounting_profiles p ON p.company_id=f.company_id AND p.workflow_status='approved' AND ${REGISTERED} AND GREATEST(m.month_start::date,f.start_date) <= COALESCE(p.effective_to,'infinity'::date) AND (m.month_start+interval '1 month')::date-1>=GREATEST(p.effective_from,COALESCE(p.vat_registered_from,p.effective_from))
        AND (p.vat_deregistered_from IS NULL OR GREATEST(m.month_start::date,f.start_date)<p.vat_deregistered_from)
      LEFT JOIN vat_periods v ON v.company_id=f.company_id AND LEAST((m.month_start+interval '1 month')::date-1,f.end_date) BETWEEN v.period_start AND v.period_end LEFT JOIN vat_returns r ON r.company_id=f.company_id AND r.vat_period_id=v.id
     WHERE f.company_id=$1 AND (m.month_start+interval '1 month')::date<=(NOW() AT TIME ZONE 'Asia/Riyadh')::date AND COALESCE(r.status,'')<>'filed'
       AND NOT EXISTS(SELECT 1 FROM ledger_source_authority x WHERE x.company_id=$1 AND x.status='active' AND x.from_date<=m.month_start::date AND x.to_date>=LEAST((m.month_start+interval '1 month')::date-1,f.end_date))
     GROUP BY f.name,f.status,m.month_start,v.id,v.status,r.id ORDER BY m.month_start` },
  { key: 'partial_vat_periods', pr: 'PR-3', title: 'حالات لا تبدأ مع بداية الفترة الضريبية: سنة مالية، أو تسجيل، أو إلغاء تسجيل، أو تغيّر الملف المحاسبي', sql: `
    WITH edges AS (
      SELECT 'سنة مالية لا تبدأ مع بداية ربع' reason,f.start_date edge,'quarterly' frequency FROM fiscal_years f WHERE f.company_id=$1 AND EXISTS(SELECT 1 FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.vat_status='registered' AND p.vat_filing_frequency='quarterly')
      UNION SELECT 'تسجيل',p.vat_registered_from,p.vat_filing_frequency FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.vat_registered_from IS NOT NULL
      UNION SELECT 'إلغاء تسجيل',p.vat_deregistered_from,p.vat_filing_frequency FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND p.vat_deregistered_from IS NOT NULL
      UNION SELECT 'تغيّر الملف المحاسبي',p.effective_from,p.vat_filing_frequency FROM company_accounting_profiles p WHERE p.company_id=$1 AND p.workflow_status='approved' AND ${REGISTERED} AND EXISTS(SELECT 1 FROM company_accounting_profiles o WHERE o.company_id=$1 AND o.workflow_status='approved' AND o.effective_from<p.effective_from))
    SELECT reason "الحالة",edge::text "التاريخ" FROM edges WHERE edge<>date_trunc(CASE WHEN frequency='monthly' THEN 'month' ELSE 'quarter' END,edge::timestamp)::date ORDER BY edge` },
  { key: 'payroll_not_posted', pr: 'PR-3', title: 'مسيرات رواتب غير مرحّلة (ستمنع إقفال شهرها وسنتها)', sql: `
    SELECT d.period_month::text "الشهر",CASE d.status WHEN 'draft' THEN 'مسودة' WHEN 'approved' THEN 'معتمد غير مرحّل' WHEN 'cancelled' THEN 'ملغى' ELSE d.status END "الحالة",COALESCE(m.status,'غير منشأ') "حالة الشهر",COALESCE(f.status,'لا توجد سنة') "حالة السنة"
      FROM payroll_drafts d LEFT JOIN fiscal_years f ON f.company_id=$1 AND d.period_month BETWEEN f.start_date AND f.end_date LEFT JOIN monthly_close_periods m ON m.company_id=$1 AND d.period_month BETWEEN m.period_start AND m.period_end
     WHERE d.company_id=$1 AND NOT EXISTS(SELECT 1 FROM journal_entries j WHERE ${POSTED('payroll', 'd.id')}) ORDER BY d.period_month` },
  { key: 'incomplete_operations', pr: 'PR-3', title: 'عمليات غير مكتملة: فواتير بانتظار الاعتماد، ومسودات أطراف ذات علاقة، ومستندات بلا تاريخ', sql: `
    SELECT 'فاتورة بانتظار الاعتماد' "النوع",i.issue_date::text "التاريخ",i.total_amount::text "المبلغ",i.id::text "المعرّف" FROM invoices i WHERE i.company_id=$1 AND i.status='submitted'
    UNION ALL SELECT 'مسودة طرف ذي علاقة',t.transaction_date::text,t.amount::text,t.id::text FROM related_party_transactions t WHERE t.company_id=$1 AND t.status='draft'
    UNION ALL SELECT 'مستند بلا تاريخ',NULL,d.total_amount::text,d.id::text FROM documents d WHERE d.company_id=$1 AND d.document_date IS NULL AND d.status IN ('uploaded','needs_review','incomplete') ORDER BY 1,2` },
];

/**
 * Runs a block of queries on one consistent snapshot that PostgreSQL keeps read-only: an INSERT, UPDATE, DELETE or DDL statement fails with SQLSTATE 25006.
 * Nothing is ever committed.
 */
export async function readOnly<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='60s'");
    await client.query("SET LOCAL lock_timeout='3s'");
    return await work(client);
  } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
}

/** Uses the real cash flow engine (it opens its own read-only transaction), so the result is exactly what the statement page and the annual package will answer. */
async function blockedCashFlow(pool: Pool, companyId: string): Promise<ImpactItem> {
  const rows: Row[] = [];
  const years = (await readOnly(pool, (c) => c.query<{ id: string; name: string; status: string }>('SELECT id,name,status FROM fiscal_years WHERE company_id=$1 ORDER BY start_date', [companyId]))).rows;
  for (const year of years) {
    try { await new CashFlowStatementService(pool).statement(companyId, year.id); } catch (error) {
      if (error instanceof CashFlowClassificationError) for (const b of error.blockers) rows.push({ 'السنة': year.name, 'حالة السنة': year.status, 'التاريخ': b.accounting_date, 'السبب': b.reason === 'unmapped' ? 'حساب غير مصنّف' : 'قيد نقدي مختلط', 'الحسابات': b.accounts.map(a => a.code).join('، '), 'القيد': b.journal_id });
      else rows.push({ 'السنة': year.name, 'حالة السنة': year.status, 'التاريخ': null, 'السبب': `تعذر إصدار القائمة: ${(error as Error).message}`, 'الحسابات': null, 'القيد': null });
    }
  }
  return { key: 'cash_flow_blocked', pr: 'PR-2', title: 'سنوات يوقف فيها قيد نقدي قائمة التدفقات (تصبح حزمتها السنوية غير قابلة للاعتماد)', rows };
}

export async function buildImpactReport(pool: Pool, companyId?: string): Promise<ImpactReport> {
  const companies = (await readOnly(pool, (c) => c.query<{ id: string; name: string }>('SELECT id,name FROM companies WHERE $1::uuid IS NULL OR id=$1 ORDER BY name,id', [companyId ?? null]))).rows;
  const report: ImpactReport = { generated_at: new Date().toISOString(), companies: [] };
  for (const company of companies) {
    const items = await readOnly(pool, async (client) => {
      const found: ImpactItem[] = [];
      for (const { sql, ...item } of ITEMS) {
        await client.query('SAVEPOINT item');
        try { found.push({ ...item, rows: (await client.query<Row>(sql, [company.id])).rows }); } catch (error) {
          // One failing item must not hide the others, and must never look like "no records".
          await client.query('ROLLBACK TO SAVEPOINT item');
          found.push({ ...item, rows: [], error: (error as Error).message });
        }
      }
      return found;
    });
    items.push(await blockedCashFlow(pool, company.id));
    report.companies.push({ ...company, items: items.sort((a, b) => a.pr.localeCompare(b.pr)) });
  }
  return report;
}

export function formatImpactReport(report: ImpactReport, limit = 20): string {
  const out = ['تقرير الأثر للحزمة 1 (قراءة فقط، لم يُكتب شيء)', `وقت الإنشاء: ${report.generated_at}`, `عدد الشركات: ${report.companies.length}`];
  for (const company of report.companies) {
    out.push('', `=== ${company.name} ===`);
    const found = company.items.filter(i => i.rows.length || i.error);
    if (!found.length) { out.push('لا توجد سجلات متأثرة.'); continue; }
    for (const item of found) {
      out.push('', `[${item.pr}] ${item.title}: ${item.error ? `تعذر الفحص (${item.error})` : item.rows.length}`);
      for (const row of item.rows.slice(0, limit)) out.push(`  - ${Object.entries(row).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join(' | ')}`);
      if (item.rows.length > limit) out.push(`  ... و${item.rows.length - limit} غيرها (استخدم --all)`);
    }
    out.push('', `بنود بلا سجلات متأثرة: ${company.items.length - found.length} من ${company.items.length}`);
  }
  return out.join('\n');
}

async function main() {
  const url = process.env['DATABASE_URL'];
  if (!url) { console.error('DATABASE_URL غير مضبوط في البيئة.'); process.exitCode = 1; return; }
  const args = process.argv.slice(2);
  const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 10_000 });
  try {
    const report = await buildImpactReport(pool, args.includes('--company') ? args[args.indexOf('--company') + 1] : undefined);
    console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatImpactReport(report, args.includes('--all') ? Infinity : 20));
    if (report.companies.some(c => c.items.some(i => i.error))) process.exitCode = 1;
  } finally { await pool.end(); }
}
if (require.main === module) main().catch((error: Error) => { console.error(`تعذر إنشاء التقرير: ${error.message}`); process.exitCode = 1; });
