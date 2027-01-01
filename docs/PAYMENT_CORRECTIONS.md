# Corrections, credit notes and advances

EQFAL-REMEDIATION-002, batch B (G-08, G-12, G-13, G-14), migration 154, completed by migration 157 (the other sources of G-08). Approved by the Owner on 2026-12-31 and 2027-01-01 for the experimental environment. **A qualified accountant must confirm it before real accounting use.**

## Correcting a posted payment or recognition
- From the posted entry: "Correct this entry". Covers the recognition and payment of an obligation, the payment of a document, an expense paid from custody and custody funding.
- EQFAL posts a linked reversal on the original date, or on the first open date after it when that month, year or tax period is closed. The posted entry, closed periods and approved packages never change. The source is released (or registered again, unposted) and is entered correctly.
- Needs the reversal permission and the permission that removes that source. `posted_source_corrections` keeps what the source was, who corrected it, when and why; the audit log has the same record.
- Order: payments before the recognition they pay. A posted invoice is corrected by a credit or debit note. Depreciation is corrected from the asset (FIXED_ASSETS_DISPOSAL_AND_CASH_FLOW.md).

## The other posted sources (migration 157)
| Source | Correction | Order and limits |
|---|---|---|
| Personal payment, its reimbursement, payroll payment | Linked reversal in an open period. The bank row is unmatched again; the personal payment stays as "corrected" and is registered again. | The reimbursement or payroll payment before its origin. A bonus payment partly refunded by the employee is refused. |
| Payroll run | Reversed on its own date and, by default, prepared again as a draft of the same month. Its advance recoveries are owed again. | Only while its month is open and after its payments are corrected. |
| Asset disposal | Reversed together with its depreciation corrections; the asset returns to the register with its schedule. | Only inside its open fiscal year. A closed year is refused until the accountant defines its treatment. |
| VAT correction entry | Reversed; the difference shows again and blocks closing until it is corrected. | Refused when it is linked to a restatement of a closed year. |

### Payroll month that can no longer be reversed
- The difference goes in a later run, per employee, as a signed amount with its reason: earnings (salary, allowances, overtime) or employer contributions. Bonuses, deductions and advance recoveries keep their own correction.
- Month of the same fiscal year: charged to the run that carries it. Month of an earlier fiscal year: a prior-period error (IAS 8.41-42). It is accepted only with a written assessment that it is not material; a material one is refused and restates the earlier year from Corrections.
- The decrease can never exceed what the earlier run recorded, nor the line of the run that carries it. Adding and removing are audited. The earlier entry and its closed month never change.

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
Migration 154 rolls back before 153, only while no correction, advance, offset or excess credit exists. After that, roll back the code only. Migration 157 rolls back first, under the same rule; the script is in its header.
