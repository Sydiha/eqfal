# Corrections, credit notes and advances

EQFAL-REMEDIATION-002, batch B (G-08, G-12, G-13, G-14), migration 154. Approved by the Owner on 2026-12-31 for the experimental environment. **A qualified accountant must confirm it before real accounting use.**

## Correcting a posted payment or recognition
- From the posted entry: "Correct this entry". Covers the recognition and payment of an obligation, the payment of a document, an expense paid from custody and custody funding.
- EQFAL posts a linked reversal on the original date, or on the first open date after it when that month, year or tax period is closed. The posted entry, closed periods and approved packages never change. The source is released (or registered again, unposted) and is entered correctly.
- Needs the reversal permission and the permission that removes that source. `posted_source_corrections` keeps what the source was, who corrected it, when and why; the audit log has the same record.
- Order: payments before the recognition they pay. A posted invoice is corrected by a credit or debit note. Payroll, personal payments, depreciation and disposal keep their own workflows.

## Credit and debit notes
- Accepted for a company outside VAT, for a paid invoice and in a later quarter. A note is reported in the tax period of its own date, which must exist and be open.
- The part above what is still owed becomes a balance of the party on an account chosen at approval: a liability for a customer, an asset for a supplier. It is refunded from the bank or offset.

## Advances and over-payments
- A bank row is recorded as an advance, after paying the open balances chosen by the user. Its entry debits or credits the receivable or payable account against the advances account.
- A VAT-registered company cannot record money received for a future supply this way: the tax point has occurred and a tax invoice is needed. The user states when it is an over-payment or a refundable amount; the statement is audited.
- An offset applies the balance to an open item of the same party, with its own entry, and can be reversed.

## Government payment with a document
The payment of a document of a government party carries its reference (SADAD, bill or assessment number) and period. An expense document may belong to a government party.

## Receivables and payables against the ledger
A difference now blocks the month and the year. Way out: post the missing entry, correct the posted one, or reverse the manual entry on the control account.

## Rollback
Migration 154 rolls back before 153, only while no correction, advance, offset or excess credit exists. After that, roll back the code only.
