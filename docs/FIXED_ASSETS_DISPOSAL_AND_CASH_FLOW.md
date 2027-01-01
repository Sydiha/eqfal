# Fixed assets: disposal, cost correction and cash flow presentation

EQFAL-REMEDIATION-001, PR-2 (G-02, G-21). Accounting policies approved by the Owner on 2026-12-31 for the experimental environment. **They still need confirmation by a qualified accountant before they are used for real accounting.**

## 1. Disposal (IAS 16.67-71)
- The disposal entry removes the full registered cost and the depreciation accumulated to the actual disposal date. A gain goes to an "other income" account and a loss to an "other expense" account, never to sales.
- Proceeds (without VAT) come from one source: an approved sale document, a recognised receivable (an insurance claim, for example), or a cash account that is not linked to a bank account. A write-off needs no source and no invoice.
- The sale or claim is recognised once, by its own journal. The disposal entry debits the same account(s) for the net proceeds, so only the gain or loss stays in profit or loss. Several disposals of one source can never use more than its net amount.
- Any other journal for the disposal is refused at posting, whatever screen created it.
- Depreciation is charged for months that end on or before the disposal date; the month of disposal itself is not charged.

Example: cost 1,200, accumulated 60, sold for 1,500 plus 225 VAT. The sale journal is Dr receivable 1,725, Cr sale account 1,500, Cr VAT 225. The disposal entry is Dr accumulated 60, Dr sale account 1,500, Cr cost 1,200, Cr gain 360.

## 2. Date
The actual disposal date is never moved. If its period is closed, the entry is recorded on a later open date of the same fiscal year, and both dates are kept. Depreciation already posted after the disposal date is corrected by new entries (`asset_depreciation_adjustment`), dated in each open month or, for closed months, on the entry date. Posted rows and journals are never edited.

## 3. Asset cost and VAT
Recoverable VAT is excluded from cost; non-recoverable VAT is part of it. A document whose VAT review or recoverability is undecided cannot be capitalised yet.

## 4. Correcting a registered cost (IAS 8 with IAS 16)
1. The general ledger is checked first. The register can only move to a cost that the ledger already carries. If the ledger carries the gross amount, the purchase journal must be corrected first (VAT correction journals come with PR-3).
2. Depreciation already posted is recalculated per fiscal year and corrected in the same transaction as the register.
3. An effect on a closed year needs a recorded materiality assessment. Not material: current year. Material: retained earnings **and** an approved restatement (comparative figures) for every closed year affected; the statement of changes in equity shows the restated opening balance.

**Useful life, residual value and start date (migration 157).** Depreciation is never reversed directly. Two different cases:
- *Error*: the figure was wrong when it was entered, and the right one was already known or available (IAS 8.5, 8.41). "Correct an error" recalculates every posted month, corrects the difference as in steps 2 and 3 above, and needs the written evidence of the error.
- *Change in estimate*: new information (IAS 8.36-38). It is approved in the depreciation policy screen and changes the coming months only.

An error cannot be corrected this way when the asset came with opening accumulated depreciation, when the start is before the first fiscal year, when an approved change in estimate took effect before that start, or against the approved policy of the category.

"Compare with the ledger" on the fixed assets page lists register, ledger and difference per account.

## 5. Cash flow statement (IAS 7)
- Collected disposal proceeds are investing (IAS 7.16(b)), also when a receivable is collected later or in parts. The part is `proceeds / receivable`, cumulative, so partial collections add up exactly.
- **VAT presentation.** Purchases and disposals of assets are shown in investing activities without the VAT that is recovered or collected; that VAT stays in operating activities. IAS 7 does not prescribe a treatment. The IFRS Interpretations Committee ([agenda decision, August 2005](https://www.ifrs.org/content/dam/ifrs/supporting-implementation/agenda-decisions/2005/ias-7-august-2005.pdf)) noted this and expected entities to disclose whether cash flows are shown gross or net of VAT. The statement and its exports therefore carry a note.
- Years already closed when migration 151 runs are listed in `cash_flow_presentation_exemptions` and keep the statement they were closed with.
- A manual cash journal that cannot be classified leaves the statement together with its full reversal, when both are in the period.

## 6. Unclassified accounts
An unclassified account blocks the statement; nothing is guessed from its code. When a closed year uses it, "Classify account" on the blocked statement shows the cash entries behind it and allows its **first** category only, if no available closed-year statement and no approved package changes. It needs `accounting.chart.edit` and `fiscal_year.close`, a reason, and is written to the audit log. It cannot be changed afterwards.

## 7. Annual package
The package reports the cash flow section as blocked, with its reasons, whenever the statement itself is refused, and cannot be finalized, reviewed or approved in that state.

## 8. Known limits
- Money collected in a period that ended before the disposal was posted (a deposit, for example) stays operating.
- Collections posted as manual journals cannot be traced to a disposal and follow the category of their account.
- A posted disposal is reversed inside its open fiscal year (PAYMENT_CORRECTIONS.md). Receipts of the sale that were already collected show as operating until the asset is disposed of again.
- A credit or debit note after the disposal is recorded in the period of the note in other income or other expense; the posted gain or loss does not change (PURCHASE_LINES_AND_SELF_ASSESSED_VAT.md).
