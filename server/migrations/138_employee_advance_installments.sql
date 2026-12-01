-- ADVANCE-PLAN-01 / PR-A: schema only for salary advance installment plans.
-- Installments are scheduling intent, never financial postings. Money still moves
-- only through payroll_employee_advance_recoveries (selected -> reserved -> posted)
-- and the unchanged posting, balance and correction rules of migration 126.
-- No historical row is rewritten. Existing recoveries become origin='manual'.

-- New capabilities follow the Full Access wildcard (075). Separation of duties is
-- enforced below through has_privileged_financial_authority() (127), which never
-- treats Full Access as a bypass.
INSERT INTO capabilities(id,implicit_full_access) VALUES
 ('employee_salary_advance.installment.manage',TRUE),
 ('employee_salary_advance.installment.approve',TRUE),
 ('payroll.deduction_policy.manage',TRUE),
 ('payroll.deduction_policy.approve',TRUE)
ON CONFLICT(id) DO UPDATE SET implicit_full_access=TRUE;

-- Jurisdiction-specific payroll deduction policy. Values are entered and approved
-- by company users; the system stores and enforces them but does not certify
-- legal compliance. Approved versions are immutable; change = new version.
CREATE TABLE payroll_deduction_policies(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 jurisdiction_code TEXT NOT NULL CHECK(jurisdiction_code ~ '^[A-Z]{2}(-[A-Z0-9]{1,8})?$'),
 wage_base TEXT NOT NULL CHECK(wage_base IN('basic','basic_plus_fixed_allowances','gross_earnings')),
 advance_recovery_max_pct NUMERIC(5,2) NOT NULL CHECK(advance_recovery_max_pct>0 AND advance_recovery_max_pct<=100),
 total_deductions_max_pct NUMERIC(5,2) CHECK(total_deductions_max_pct IS NULL OR (total_deductions_max_pct>0 AND total_deductions_max_pct<=100)),
 effective_from DATE NOT NULL CHECK(EXTRACT(DAY FROM effective_from)=1),
 legal_basis_reference TEXT NOT NULL CHECK(char_length(btrim(legal_basis_reference)) BETWEEN 3 AND 1000),
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN('draft','approved','retired')),
 created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 approved_by UUID REFERENCES users(id) ON DELETE RESTRICT, approved_at TIMESTAMPTZ,
 retired_by UUID REFERENCES users(id) ON DELETE RESTRICT, retired_at TIMESTAMPTZ, retire_reason TEXT,
 UNIQUE(id,company_id),
 CHECK((status='draft' AND approved_by IS NULL AND approved_at IS NULL AND retired_by IS NULL AND retired_at IS NULL AND retire_reason IS NULL)
    OR (status='approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND retired_by IS NULL AND retired_at IS NULL AND retire_reason IS NULL)
    OR (status='retired' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND retired_by IS NOT NULL AND retired_at IS NOT NULL AND char_length(btrim(retire_reason)) BETWEEN 10 AND 1000)));
CREATE UNIQUE INDEX payroll_deduction_policies_effective_uidx ON payroll_deduction_policies(company_id,effective_from) WHERE status='approved';

CREATE FUNCTION guard_payroll_deduction_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   IF NEW.status<>'draft' THEN RAISE EXCEPTION 'deduction policies must be created as draft' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF TG_OP='DELETE' THEN
   IF OLD.status<>'draft' THEN RAISE EXCEPTION 'approved deduction policy history is immutable' USING ERRCODE='55000'; END IF;
   RETURN OLD;
 END IF;
 IF (NEW.id,NEW.company_id,NEW.created_by,NEW.created_at) IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.created_by,OLD.created_at) THEN
   RAISE EXCEPTION 'deduction policy identity is immutable' USING ERRCODE='55000'; END IF;
 IF OLD.status='draft' AND NEW.status='draft' THEN RETURN NEW; END IF;
 IF (NEW.jurisdiction_code,NEW.wage_base,NEW.advance_recovery_max_pct,NEW.total_deductions_max_pct,NEW.effective_from,NEW.legal_basis_reference)
    IS DISTINCT FROM (OLD.jurisdiction_code,OLD.wage_base,OLD.advance_recovery_max_pct,OLD.total_deductions_max_pct,OLD.effective_from,OLD.legal_basis_reference) THEN
   RAISE EXCEPTION 'deduction policy terms are immutable once decided' USING ERRCODE='55000'; END IF;
 IF OLD.status='draft' AND NEW.status='approved' THEN
   IF NEW.approved_by=NEW.created_by AND NOT has_privileged_financial_authority(NEW.company_id,NEW.approved_by) THEN
     RAISE EXCEPTION 'deduction policy requires an independent approver' USING ERRCODE='42501'; END IF;
   RETURN NEW;
 END IF;
 IF OLD.status='approved' AND NEW.status='retired' AND (NEW.approved_by,NEW.approved_at) IS NOT DISTINCT FROM (OLD.approved_by,OLD.approved_at) THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'invalid or immutable deduction policy transition' USING ERRCODE='55000';
END $$;
CREATE TRIGGER payroll_deduction_policy_guard BEFORE INSERT OR UPDATE OR DELETE ON payroll_deduction_policies
 FOR EACH ROW EXECUTE FUNCTION guard_payroll_deduction_policy();

-- One plan version per change. The agreed amount or percentage is free; the
-- effective deduction is capped later by the approved policy.
CREATE TABLE employee_advance_installment_plans(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 advance_id UUID NOT NULL, employee_id UUID NOT NULL,
 method TEXT NOT NULL CHECK(method IN('fixed','percentage')),
 fixed_amount NUMERIC(18,2), percentage NUMERIC(5,2),
 first_month DATE NOT NULL CHECK(EXTRACT(DAY FROM first_month)=1),
 agreement_date DATE, agreement_reference TEXT CHECK(agreement_reference IS NULL OR char_length(btrim(agreement_reference)) BETWEEN 1 AND 500),
 agreement_document_id UUID,
 supersedes_plan_id UUID,
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN('draft','approved','superseded','cancelled')),
 idempotency_key UUID NOT NULL,
 created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 approved_by UUID REFERENCES users(id) ON DELETE RESTRICT, approved_at TIMESTAMPTZ,
 ended_by UUID REFERENCES users(id) ON DELETE RESTRICT, ended_at TIMESTAMPTZ, end_reason TEXT,
 UNIQUE(id,company_id), UNIQUE(company_id,created_by,idempotency_key),
 FOREIGN KEY(advance_id,company_id) REFERENCES employee_salary_advances(id,company_id) ON DELETE RESTRICT,
 FOREIGN KEY(employee_id,company_id) REFERENCES employees(id,company_id) ON DELETE RESTRICT,
 FOREIGN KEY(agreement_document_id,company_id) REFERENCES documents(id,company_id) ON DELETE RESTRICT,
 FOREIGN KEY(supersedes_plan_id,company_id) REFERENCES employee_advance_installment_plans(id,company_id) ON DELETE RESTRICT,
 CHECK((method='fixed' AND fixed_amount>0 AND percentage IS NULL) OR (method='percentage' AND percentage>0 AND percentage<=100 AND fixed_amount IS NULL)),
 CHECK((status='draft' AND approved_by IS NULL AND approved_at IS NULL AND ended_by IS NULL AND ended_at IS NULL AND end_reason IS NULL)
    OR (status='approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND agreement_date IS NOT NULL
        AND (agreement_reference IS NOT NULL OR agreement_document_id IS NOT NULL) AND ended_by IS NULL AND ended_at IS NULL AND end_reason IS NULL)
    OR (status='superseded' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND ended_by IS NOT NULL AND ended_at IS NOT NULL AND char_length(btrim(end_reason)) BETWEEN 10 AND 1000)
    OR (status='cancelled' AND ended_by IS NOT NULL AND ended_at IS NOT NULL AND char_length(btrim(end_reason)) BETWEEN 10 AND 1000)));
CREATE UNIQUE INDEX employee_advance_installment_plans_approved_uidx ON employee_advance_installment_plans(company_id,advance_id) WHERE status='approved';
CREATE INDEX employee_advance_installment_plans_advance_idx ON employee_advance_installment_plans(company_id,advance_id,created_at DESC);

-- One row per advance per month (not per plan), so a reschedule can never create
-- a second installment for the same month. Rows hold the calculation snapshot
-- only; the amount still owed is always derived from the advance balance.
CREATE TABLE employee_advance_installments(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
 plan_id UUID NOT NULL, advance_id UUID NOT NULL, employee_id UUID NOT NULL,
 due_month DATE NOT NULL CHECK(EXTRACT(DAY FROM due_month)=1),
 status TEXT NOT NULL DEFAULT 'due' CHECK(status IN('due','deferred')),
 wage_base_amount NUMERIC(18,2) CHECK(wage_base_amount IS NULL OR wage_base_amount>=0),
 agreed_amount NUMERIC(18,2) CHECK(agreed_amount IS NULL OR agreed_amount>=0),
 policy_id UUID,
 policy_cap_amount NUMERIC(18,2) CHECK(policy_cap_amount IS NULL OR policy_cap_amount>=0),
 net_available_amount NUMERIC(18,2) CHECK(net_available_amount IS NULL OR net_available_amount>=0),
 proposed_amount NUMERIC(18,2) CHECK(proposed_amount IS NULL OR proposed_amount>=0),
 limited_by TEXT CHECK(limited_by IS NULL OR limited_by IN('none','policy','net','balance','no_payroll_line')),
 reason TEXT CHECK(reason IS NULL OR char_length(btrim(reason)) BETWEEN 10 AND 1000),
 created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 UNIQUE(id,company_id), CONSTRAINT employee_advance_installments_month_uidx UNIQUE(company_id,advance_id,due_month),
 FOREIGN KEY(plan_id,company_id) REFERENCES employee_advance_installment_plans(id,company_id) ON DELETE RESTRICT,
 FOREIGN KEY(advance_id,company_id) REFERENCES employee_salary_advances(id,company_id) ON DELETE RESTRICT,
 FOREIGN KEY(employee_id,company_id) REFERENCES employees(id,company_id) ON DELETE RESTRICT,
 FOREIGN KEY(policy_id,company_id) REFERENCES payroll_deduction_policies(id,company_id) ON DELETE RESTRICT,
 CHECK(status<>'deferred' OR reason IS NOT NULL),
 CHECK(proposed_amount IS NULL OR ((agreed_amount IS NULL OR proposed_amount<=agreed_amount)
   AND (policy_cap_amount IS NULL OR proposed_amount<=policy_cap_amount)
   AND (net_available_amount IS NULL OR proposed_amount<=net_available_amount))),
 CHECK(policy_cap_amount IS NULL OR policy_id IS NOT NULL));
CREATE INDEX employee_advance_installments_plan_idx ON employee_advance_installments(company_id,plan_id,due_month);

ALTER TABLE payroll_employee_advance_recoveries
 ADD COLUMN installment_id UUID,
 ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin IN('manual','installment')),
 ADD COLUMN reviewed_by UUID REFERENCES users(id) ON DELETE RESTRICT,
 ADD COLUMN reviewed_at TIMESTAMPTZ,
 ADD CONSTRAINT payroll_recovery_installment_company_fk FOREIGN KEY(installment_id,company_id) REFERENCES employee_advance_installments(id,company_id) ON DELETE RESTRICT,
 ADD CONSTRAINT payroll_recovery_origin_link_check CHECK(origin='manual' OR installment_id IS NOT NULL),
 ADD CONSTRAINT payroll_recovery_review_pair_check CHECK((reviewed_by IS NULL)=(reviewed_at IS NULL));
-- Posted is included on purpose: an installment belongs to one payroll month,
-- that month has exactly one draft (114) and a posted draft cannot be edited.
-- Corrections never touch the recovery row; they raise the advance balance, which
-- later months recover through their own installments.
CREATE UNIQUE INDEX payroll_recovery_installment_uidx ON payroll_employee_advance_recoveries(company_id,installment_id)
 WHERE installment_id IS NOT NULL AND status IN('selected','reserved','posted');

-- Same rules as 126, plus: installment link and origin are immutable, review
-- evidence is immutable after selection, and a selected row may record review.
CREATE OR REPLACE FUNCTION guard_payroll_recovery_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN IF NEW.status='posted' THEN RAISE EXCEPTION 'payroll recovery can only post from an approved reservation' USING ERRCODE='23514'; END IF; RETURN NEW; END IF;
 IF TG_OP='DELETE' OR OLD.status IN('posted','released','expired') THEN RAISE EXCEPTION 'payroll recovery history is immutable' USING ERRCODE='55000'; END IF;
 IF OLD.status='selected' AND NEW.status='selected' THEN
   -- Review evidence may be recorded once and is immutable afterwards.
   IF (to_jsonb(NEW)-'reviewed_by'-'reviewed_at') IS DISTINCT FROM (to_jsonb(OLD)-'reviewed_by'-'reviewed_at')
     OR OLD.reviewed_by IS NOT NULL OR OLD.reviewed_at IS NOT NULL OR NEW.reviewed_by IS NULL THEN
     RAISE EXCEPTION 'invalid or immutable payroll recovery transition' USING ERRCODE='55000'; END IF;
   RETURN NEW;
 END IF;
 IF (NEW.id,NEW.company_id,NEW.draft_id,NEW.employee_id,NEW.advance_id,NEW.amount,NEW.created_by,NEW.created_at,NEW.installment_id,NEW.origin,NEW.reviewed_by,NEW.reviewed_at)
   IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.draft_id,OLD.employee_id,OLD.advance_id,OLD.amount,OLD.created_by,OLD.created_at,OLD.installment_id,OLD.origin,OLD.reviewed_by,OLD.reviewed_at)
 OR NOT ((OLD.status='selected' AND NEW.status IN('reserved','released')) OR (OLD.status='reserved' AND NEW.status IN('posted','released','expired'))) THEN
   RAISE EXCEPTION 'invalid or immutable payroll recovery transition' USING ERRCODE='55000'; END IF;
 IF OLD.status='reserved' AND NEW.status='posted' AND (OLD.expires_at IS NULL OR OLD.expires_at<=clock_timestamp()) THEN
   RAISE EXCEPTION 'expired payroll recovery reservation cannot post' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

-- Link validation. Trigger name sorts after payroll_recovery_reservation_guard so
-- the lock order stays draft -> advance -> installment -> plan.
CREATE FUNCTION enforce_payroll_recovery_installment_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE i employee_advance_installments%ROWTYPE; period DATE; plan_status TEXT;
BEGIN
 IF NEW.installment_id IS NULL THEN RETURN NEW; END IF;
 SELECT period_month INTO period FROM payroll_drafts WHERE id=NEW.draft_id AND company_id=NEW.company_id;
 SELECT * INTO i FROM employee_advance_installments WHERE id=NEW.installment_id AND company_id=NEW.company_id FOR UPDATE;
 SELECT status INTO plan_status FROM employee_advance_installment_plans WHERE id=i.plan_id AND company_id=i.company_id FOR SHARE;
 IF i.id IS NULL OR i.advance_id<>NEW.advance_id OR i.employee_id<>NEW.employee_id OR i.due_month IS DISTINCT FROM period
   OR i.status<>'due' OR plan_status IS DISTINCT FROM 'approved' THEN
   RAISE EXCEPTION 'payroll recovery installment link invalid' USING ERRCODE='23514'; END IF;
 IF NEW.origin='installment' AND (i.proposed_amount IS NULL OR NEW.amount>i.proposed_amount) THEN
   RAISE EXCEPTION 'installment recovery exceeds proposed amount' USING ERRCODE='23514'; END IF;
 IF i.policy_cap_amount IS NOT NULL AND NEW.amount>i.policy_cap_amount THEN
   RAISE EXCEPTION 'installment recovery exceeds deduction policy cap' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER payroll_recovery_zz_installment_link BEFORE INSERT ON payroll_employee_advance_recoveries
 FOR EACH ROW EXECUTE FUNCTION enforce_payroll_recovery_installment_link();

CREATE FUNCTION guard_employee_advance_installment_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE adv RECORD;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'installment plan history is immutable' USING ERRCODE='55000'; END IF;
 IF TG_OP='INSERT' THEN
   IF NEW.status<>'draft' THEN RAISE EXCEPTION 'installment plans must be created as draft' USING ERRCODE='23514'; END IF;
   IF NOT EXISTS(SELECT 1 FROM employee_salary_advances a WHERE a.id=NEW.advance_id AND a.company_id=NEW.company_id AND a.employee_id=NEW.employee_id) THEN
     RAISE EXCEPTION 'installment plan employee must own the advance' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF (NEW.id,NEW.company_id,NEW.advance_id,NEW.employee_id,NEW.supersedes_plan_id,NEW.idempotency_key,NEW.created_by,NEW.created_at)
   IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.advance_id,OLD.employee_id,OLD.supersedes_plan_id,OLD.idempotency_key,OLD.created_by,OLD.created_at) THEN
   RAISE EXCEPTION 'installment plan identity is immutable' USING ERRCODE='55000'; END IF;
 IF OLD.status='draft' AND NEW.status IN('draft','cancelled') THEN RETURN NEW; END IF;
 IF (NEW.method,NEW.fixed_amount,NEW.percentage,NEW.first_month,NEW.agreement_date,NEW.agreement_reference,NEW.agreement_document_id)
   IS DISTINCT FROM (OLD.method,OLD.fixed_amount,OLD.percentage,OLD.first_month,OLD.agreement_date,OLD.agreement_reference,OLD.agreement_document_id) THEN
   RAISE EXCEPTION 'installment plan terms are immutable once decided' USING ERRCODE='55000'; END IF;
 IF OLD.status='draft' AND NEW.status='approved' THEN
   IF NEW.approved_by=NEW.created_by AND NOT has_privileged_financial_authority(NEW.company_id,NEW.approved_by) THEN
     RAISE EXCEPTION 'installment plan requires an independent approver' USING ERRCODE='42501'; END IF;
   SELECT status,issue_date INTO adv FROM employee_salary_advances WHERE id=NEW.advance_id AND company_id=NEW.company_id FOR UPDATE;
   IF adv.status IS DISTINCT FROM 'issued' THEN RAISE EXCEPTION 'installment plan requires an issued advance' USING ERRCODE='23514'; END IF;
   IF NEW.first_month<date_trunc('month',adv.issue_date)::date THEN RAISE EXCEPTION 'first installment month precedes the advance issue month' USING ERRCODE='23514'; END IF;
   -- Only an editable (draft) or not yet created payroll month may start a plan.
   -- approved covers posted payroll; cancelled/invalidated months keep their unique
   -- period row (114) and can never carry payroll again.
   IF EXISTS(SELECT 1 FROM payroll_drafts d WHERE d.company_id=NEW.company_id AND d.period_month=NEW.first_month AND d.status<>'draft')
     OR EXISTS(SELECT 1 FROM journal_entries j JOIN payroll_drafts d ON d.id=j.source_id AND d.company_id=j.company_id
       WHERE j.company_id=NEW.company_id AND j.source_type='payroll' AND j.status='posted' AND d.period_month=NEW.first_month) THEN
     RAISE EXCEPTION 'first installment month payroll is no longer editable' USING ERRCODE='23514'; END IF;
   -- Same closed-period rules as assertAccountingDateWritable (fiscal year, then monthly close).
   -- Future months without a fiscal year or close period row are not restricted here.
   IF EXISTS(SELECT 1 FROM fiscal_years f WHERE f.company_id=NEW.company_id AND f.status='closed' AND NEW.first_month BETWEEN f.start_date AND f.end_date)
     OR EXISTS(SELECT 1 FROM monthly_close_periods m WHERE m.company_id=NEW.company_id AND m.status='closed' AND NEW.first_month BETWEEN m.period_start AND m.period_end) THEN
     RAISE EXCEPTION 'first installment month is in a closed accounting period' USING ERRCODE='23514'; END IF;
   IF NOT EXISTS(SELECT 1 FROM payroll_deduction_policies p WHERE p.company_id=NEW.company_id AND p.status='approved' AND p.effective_from<=NEW.first_month) THEN
     RAISE EXCEPTION 'an approved payroll deduction policy is required' USING ERRCODE='23514'; END IF;
   IF NEW.supersedes_plan_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM employee_advance_installment_plans s WHERE s.id=NEW.supersedes_plan_id AND s.company_id=NEW.company_id AND s.advance_id=NEW.advance_id AND s.status='superseded') THEN
     RAISE EXCEPTION 'superseded plan must be ended first' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF OLD.status='approved' AND NEW.status IN('superseded','cancelled') AND (NEW.approved_by,NEW.approved_at) IS NOT DISTINCT FROM (OLD.approved_by,OLD.approved_at) THEN
   -- Active selected or reserved recoveries under the old terms must be released first
   -- (selected: replace the selection; reserved: return the payroll draft to draft).
   IF EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r JOIN employee_advance_installments i ON i.id=r.installment_id AND i.company_id=r.company_id
     WHERE i.company_id=OLD.company_id AND i.plan_id=OLD.id AND r.status IN('selected','reserved')) THEN
     RAISE EXCEPTION 'release selected or reserved installment recoveries before ending the plan' USING ERRCODE='55000'; END IF;
   RETURN NEW;
 END IF;
 RAISE EXCEPTION 'invalid or immutable installment plan transition' USING ERRCODE='55000';
END $$;
CREATE TRIGGER employee_advance_installment_plan_guard BEFORE INSERT OR UPDATE OR DELETE ON employee_advance_installment_plans
 FOR EACH ROW EXECUTE FUNCTION guard_employee_advance_installment_plan();

CREATE FUNCTION guard_employee_advance_installment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p RECORD; target UUID;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'installment history is immutable' USING ERRCODE='55000'; END IF;
 IF TG_OP='UPDATE' THEN
   IF (NEW.id,NEW.company_id,NEW.advance_id,NEW.employee_id,NEW.due_month,NEW.created_by,NEW.created_at)
     IS DISTINCT FROM (OLD.id,OLD.company_id,OLD.advance_id,OLD.employee_id,OLD.due_month,OLD.created_by,OLD.created_at) THEN
     RAISE EXCEPTION 'installment identity is immutable' USING ERRCODE='55000'; END IF;
   -- Frozen once payroll for the month left draft or a reservation/posting references it.
   IF EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=OLD.company_id AND r.installment_id=OLD.id AND r.status IN('reserved','posted'))
     OR EXISTS(SELECT 1 FROM payroll_drafts d WHERE d.company_id=OLD.company_id AND d.period_month=OLD.due_month AND d.status<>'draft') THEN
     RAISE EXCEPTION 'installment is frozen by payroll history' USING ERRCODE='55000'; END IF;
   IF (NEW.plan_id IS DISTINCT FROM OLD.plan_id OR NEW.status IS DISTINCT FROM OLD.status)
     AND EXISTS(SELECT 1 FROM payroll_employee_advance_recoveries r WHERE r.company_id=OLD.company_id AND r.installment_id=OLD.id AND r.status='selected') THEN
     RAISE EXCEPTION 'release the selected recovery before changing the installment' USING ERRCODE='55000'; END IF;
 ELSE
   IF EXISTS(SELECT 1 FROM payroll_drafts d WHERE d.company_id=NEW.company_id AND d.period_month=NEW.due_month AND d.status<>'draft') THEN
     RAISE EXCEPTION 'installment month payroll is no longer editable' USING ERRCODE='55000'; END IF;
 END IF;
 IF TG_OP='INSERT' OR NEW.plan_id IS DISTINCT FROM OLD.plan_id THEN
   SELECT status,advance_id,employee_id,first_month INTO p FROM employee_advance_installment_plans WHERE id=NEW.plan_id AND company_id=NEW.company_id FOR SHARE;
   IF p.status IS DISTINCT FROM 'approved' OR p.advance_id<>NEW.advance_id OR p.employee_id<>NEW.employee_id OR NEW.due_month<p.first_month THEN
     RAISE EXCEPTION 'installment must belong to the approved plan of its advance' USING ERRCODE='23514'; END IF;
 END IF;
 IF NEW.policy_id IS NOT NULL AND (TG_OP='INSERT' OR NEW.policy_id IS DISTINCT FROM OLD.policy_id OR NEW.policy_cap_amount IS DISTINCT FROM OLD.policy_cap_amount) THEN
   SELECT id INTO target FROM payroll_deduction_policies WHERE company_id=NEW.company_id AND status='approved' AND effective_from<=NEW.due_month ORDER BY effective_from DESC LIMIT 1;
   IF target IS DISTINCT FROM NEW.policy_id THEN RAISE EXCEPTION 'installment must use the deduction policy in force for its month' USING ERRCODE='23514'; END IF;
 END IF;
 NEW.updated_at:=NOW();
 RETURN NEW;
END $$;
CREATE TRIGGER employee_advance_installment_guard BEFORE INSERT OR UPDATE OR DELETE ON employee_advance_installments
 FOR EACH ROW EXECUTE FUNCTION guard_employee_advance_installment();
