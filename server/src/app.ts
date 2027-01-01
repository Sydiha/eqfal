import { ListQueryError } from './shared/list-page';
import express, { Request, Response, NextFunction } from 'express';
import { compressLargeJson } from './shared/compress-json';
import { healthRouter } from './modules/health/health.router';
import { authRouter } from './modules/auth/auth.router';
import { fiscalYearRouter } from './modules/fiscal-years/fiscal-year.router';
import { documentRouter } from './modules/documents/document.router';
import { bankRouter } from './modules/banking/bank.router';
import { bankImportResumeRouter } from './modules/banking/bank-import-resume.router';
import { manualBankTransactionRouter } from './modules/banking/manual-bank-transaction';
import { bankReconciliationRouter } from './modules/banking/bank-reconciliation.router';
import { bankStatementRouter } from './modules/banking/bank-statement.router';
import { documentSettlementRouter } from './modules/banking/document-settlement.router';
import { custodyRouter } from './modules/banking/custody.router';
import { partnerRouter } from './modules/partners/partner.router';
import { partnerTransactionRouter } from './modules/partners/partner-transaction.router';
import { relatedPartyRouter } from './modules/related-parties/related-party.router';
import { groupRouter } from './modules/group-accounting/group.router';
import { correctionRouter } from './modules/accounting-corrections/correction.router';
import { restatementRouter } from './modules/restatements/restatement.router';
import { bankClassificationRouter } from './modules/banking/bank-classification';
import { personalPaymentRouter } from './modules/personal-payments/personal-payment.router';
import { payrollRouter } from './modules/payroll/payroll.router';
import { employeeCostRouter } from './modules/employee-costs/employee-cost.router';
import { bonusRouter } from './modules/employee-costs/bonus.router';
import { employeeCostPaymentRouter } from './modules/employee-costs/employee-cost-payment.router';
import { employeeSalaryAdvanceRouter } from './modules/employee-advances/employee-salary-advance.router';
import { advanceInstallmentRouter } from './modules/employee-advances/advance-installment.router';
import { paymentCorrectionsRouter } from './modules/obligations/payment-corrections.router';
import { obligationRouter } from './modules/obligations/obligation.router';
import { obligationAgingRouter } from './modules/obligations/obligation-aging';
import { monthlyCloseRouter } from './modules/monthly-close/monthly-close.router';
import { vatRouter } from './modules/vat/vat.router';
import { vatReportRouter } from './modules/vat/vat-report.router';
import { vatAdjustmentsRouter } from './modules/vat/vat-adjustments.router';
import { vatCorrectionsRouter } from './modules/vat/vat-corrections.router';
import { subledgerReconciliationRouter } from './modules/accounting/subledger-reconciliation';
import { vatReturnsRouter } from './modules/vat/vat-returns.router';
import { accountingRouter } from './modules/accounting/accounting.router';
import { salesRouter } from './modules/sales/sales.router';
import { purchasesRouter } from './modules/purchases/purchases.router';
import { fixedAssetsRouter } from './modules/fixed-assets/fixed-assets.router';
import { assetPolicyRouter } from './modules/fixed-assets/asset-policy.router';
import { assetEstimateChangeRouter } from './modules/fixed-assets/asset-estimate-change.router';
import { companyRouter } from './modules/companies/company.router';
import { companyAccountingProfileRouter } from './modules/company-accounting-profile/company-accounting-profile.router';
import { openingBalancesRouter } from './modules/opening-balances/opening-balances.router';
import { periodicAdjustmentsRouter } from './modules/periodic-adjustments/periodic-adjustments.router';
import { annualClosingRouter } from './modules/annual-closing/annual-closing.router';
import { externalAuditRouter } from './modules/external-audit/external-audit.router';
import { taxWorkpaperRouter } from './modules/tax-working-papers/tax-working-paper.router';
import { zakatWorksheetRouter } from './modules/zakat-worksheets/zakat-worksheet.router';
import { accessAdministrationRouter } from './modules/memberships/access-administration.router';
import { systemAdminRouter } from './modules/memberships/system-admin.router';
import { homeAlertsRouter } from './modules/home-alerts/home-alerts.router';
import { managerFinancialSnapshotRouter } from './modules/manager-financial-snapshot/manager-financial-snapshot.router';
import { whtReviewRouter } from './modules/wht-reviews/wht-review.router';
import { auditLogRouter } from './modules/audit-log/audit-log.router';
import { invoiceRouter } from './modules/invoices/invoice.router';
import { invoiceAccountMappingRouter } from './modules/invoices/invoice-account-mapping.router';
import { recordDeletionRouter } from './modules/record-deletion/record-deletion.router';
import { recurringInvoiceRouter } from './modules/invoices/recurring-invoice.router';
import { ledgerSourceAuthorityRouter } from './modules/ledger-source-authority/ledger-source-authority.router';
import { historicalRecordsRouter } from './modules/historical-records/historical-records.router';
import logger from './shared/logger';
import config from './config';
import { securityHeaders } from './shared/security-headers';
import { validationErrorCodes } from './shared/validation-errors';
import { frontendRouter } from './shared/frontend-static';

const app = express();

// Client IP (used by login rate limiting) honours X-Forwarded-For only for the proxies named in TRUST_PROXY.
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');
app.use(securityHeaders(config.env === 'production'));

// Chart imports are bounded per batch and need more room than ordinary API writes; leave every other route at the existing 64 KB limit.
app.use('/api/accounts/import', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '64kb' }));

// Every 400 without a module-specific code gets a stable code + offending fields (AUD-03).
app.use('/api', compressLargeJson);
app.use('/api', validationErrorCodes);

// Structured request logging. Never log bodies/cookies/auth tokens.
app.use((req: Request, _res: Response, next: NextFunction) => {
  logger.info({ method: req.method, url: req.path }, 'request'); // path only: query strings can carry search terms, names or tokens (AUD-10)
  next();
});

// Module routers
app.use('/api', healthRouter);
app.use('/api', authRouter);
app.use('/api', fiscalYearRouter);
app.use('/api', documentRouter);
app.use('/api', bankRouter);
app.use('/api', bankImportResumeRouter);
app.use('/api', manualBankTransactionRouter);
app.use('/api', bankReconciliationRouter);
app.use('/api', bankStatementRouter);
app.use('/api', documentSettlementRouter);
app.use('/api', custodyRouter);
app.use('/api', partnerRouter);
app.use('/api', partnerTransactionRouter);
app.use('/api', relatedPartyRouter);
app.use('/api', groupRouter);
app.use('/api', correctionRouter);
app.use('/api', restatementRouter);
app.use('/api', bankClassificationRouter);
app.use('/api', personalPaymentRouter);
app.use('/api', employeeCostRouter);
app.use('/api', bonusRouter);
app.use('/api', payrollRouter);
app.use('/api', employeeCostPaymentRouter);
app.use('/api', employeeSalaryAdvanceRouter);
app.use('/api', advanceInstallmentRouter);
app.use('/api', obligationAgingRouter);
app.use('/api', obligationRouter);
app.use('/api', paymentCorrectionsRouter);
app.use('/api', monthlyCloseRouter);
app.use('/api', vatRouter);
app.use('/api', vatReportRouter);
app.use('/api', vatAdjustmentsRouter);
app.use('/api', vatCorrectionsRouter);
app.use('/api', subledgerReconciliationRouter);
app.use('/api', vatReturnsRouter);
app.use('/api', recordDeletionRouter);
app.use('/api', accountingRouter);
app.use('/api', ledgerSourceAuthorityRouter);
app.use('/api', historicalRecordsRouter);
app.use('/api', salesRouter);
app.use('/api', purchasesRouter);
app.use('/api', fixedAssetsRouter);
app.use('/api', assetPolicyRouter);
app.use('/api', assetEstimateChangeRouter);
app.use('/api', companyAccountingProfileRouter);
app.use('/api', openingBalancesRouter);
app.use('/api', periodicAdjustmentsRouter);
app.use('/api', annualClosingRouter);
app.use('/api', externalAuditRouter);
app.use('/api', taxWorkpaperRouter);
app.use('/api', zakatWorksheetRouter);
app.use('/api', accessAdministrationRouter);
app.use('/api', systemAdminRouter);
app.use('/api', companyRouter);
app.use('/api', homeAlertsRouter);
app.use('/api', managerFinancialSnapshotRouter);
app.use('/api', whtReviewRouter);
app.use('/api', auditLogRouter);
app.use('/api', invoiceRouter);
app.use('/api', invoiceAccountMappingRouter);
app.use('/api', recurringInvoiceRouter);

// Production only: serve the built React app (client/dist) and SPA routes from the same origin as the API.
// Development keeps the Vite dev server + proxy and is unaffected.
if (config.env === 'production') app.use(frontendRouter(config.frontendDistDir));

// 404
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

// Central error boundary: log server-side details, return a generic response.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  // Client errors raised by body parsing (malformed JSON, oversized body): fixed messages, never the parser's text.
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 400 || status === 413) {
    res.status(status).json({ error: status === 413 ? 'Payload too large' : 'Invalid request body', code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY' });
    return;
  }
  if (err instanceof ListQueryError) {
    res.status(400).json({ error: err.message, code: 'LIST_QUERY_INVALID' });
    return;
  }
  // PostgreSQL 22P02 (invalid_text_representation) / 22007 / 22008: a malformed identifier or date reached a typed column. It is a client error
  // (400), not a server fault; handled once here so no route can turn it into a 500. Details stay in the log only.
  const pgCode = (err as { code?: unknown } | null)?.code;
  if (pgCode === '22P02' || pgCode === '22007' || pgCode === '22008') {
    logger.warn({ pgCode }, 'Malformed value rejected by the database');
    res.status(400).json({ error: 'Invalid identifier or value', code: 'INVALID_IDENTIFIER' });
    return;
  }
  logger.error({ err }, 'Unhandled request error');
  res.status(500).json({ error: 'Internal server error' });
});

export default app;
