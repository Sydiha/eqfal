# VAT against the ledger and the closing controls

EQFAL-REMEDIATION-001, PR-3 (G-04, G-05, G-06, G-07, G-15, G-17), migration 152. The eight policies were approved by the Owner on 2026-12-31 for the experimental environment only. **They still need confirmation by a qualified accountant before they are used for real accounting.**

## 1. VAT accounts
- A VAT-registered company maps three accounts: output VAT, input VAT and VAT settlement (Invoice account mapping). A former VAT account keeps counting after the mapping changes, unless the user states that it was mapped by mistake (audited).
- Manual entries on these accounts are accepted only to pay, refund or net VAT.
- The entry of a document is posted only after its VAT review, with exactly the reviewed recoverable VAT, on the mapped account and on the date of the document.

## 2. VAT against the ledger
For every document, invoice, credit or debit note: VAT of the review plus applied adjustments, less the VAT posted for it over **all** dates and all ways of payment (obligation, custody, personal payment).
- Zero: agrees. If the posting is in another tax period, the item is a **timing difference**: shown in both periods, counted once in the return, blocks nothing.
- Not zero (shortage, excess or duplicate), or VAT that belongs to no item: **blocks** the month close, the tax period close, the preparation and approval of the return, and the year close. A written reason never replaces the correction.

## 3. VAT correction entry
The server computes the amount; the user chooses the account that carried the VAT (one of the accounts of the item's own posted entry, when it has a usable one), an open date and the reason. The wrong entry, the review and closed returns are never edited. When the error was posted in a closed year (IAS 8), a written materiality assessment is required. Not material: open year. Material: retained earnings **and** an approved restatement of every closed year affected; the statement of changes in equity shows it as an adjustment of the opening balance. A document whose date has no open fiscal year is recognised by the same entry.

## 4. Tax periods
A period is a calendar month or quarter, shortened only by the registration window, a change of the filing data, an active cut-over range, or the first day of the books in EQFAL. Before a year closes, every registered day in it is covered by a closed period with a filed return. A period that crosses two fiscal years is **one** period that both years need; it is never waived.

## 5. Closing
| Finding | Month | Year | Way out |
| --- | --- | --- | --- |
| VAT difference, VAT accounts not mapped | blocks | blocks | correction entry, posting the item, or mapping |
| Tax period missing, open or not filed | no | blocks | create, close, file |
| Payroll draft, or approved and not posted | blocks | blocks | post, or cancel with a reason; a cancelled run never blocks and can be restored |
| Pending recovery correction | blocks | blocks | post or withdraw |
| Submitted invoice | blocks | blocks | approve, return or cancel |
| Related-party draft | blocks | blocks | post or delete |
| Undated document, refused cash flow statement | notice / no | blocks | enter the date or reject; classify the account |
| Month closed before the opening entry | later months | blocks | "Revalidate month"; if it fails, reopen, fix and close it |
| Draft invoice, employee without payroll | notice | notice | complete it if it is due |
| Receivables or payables differ from the ledger | blocks | blocks | "Match with ledger" lists the causes; see [PAYMENT_CORRECTIONS.md](PAYMENT_CORRECTIONS.md) |

The sub-ledger difference was a notice until migration 154 gave every cause a correction. Companies without a control account that EQFAL can recognise (a posted obligation, an opening balance or an account mapping) have nothing to compare, and the page says so.

Nothing here reopens a period, changes a posted journal, or touches a closed year or an approved annual package.

## 6. Settlements and self-review
- A payment or collection is posted on the account that recognised the item (or its opening balance), after that entry. An opening balance spread over several accounts needs the user's split, which is audited.
- System administrators, and company and finance managers inside their own company, may confirm their own manual bank entry and opening cash count. The audit log records a self-review; opening cash also needs a reason. Everyone else still needs a second person. The database enforces the same rule.

## 7. Known limits
- Reverse-charge VAT and import VAT are purchase invoice lines (PURCHASE_LINES_AND_SELF_ASSESSED_VAT.md). A manual entry for them on the VAT accounts is refused.
- A posted settlement, recognition, disposal or VAT correction is corrected by a linked reversal (PAYMENT_CORRECTIONS.md). A VAT correction linked to a restatement of a closed year is not reversed. The amount of a VAT correction is always computed; a wrong choice between the accounts of the original entry is moved by a manual entry.
- The part of a tax period before the first day of the books, or inside a cut-over range, is not checked by EQFAL.
- An adjustment is entered while the first month of its tax period is open; otherwise that month is reopened first.
- The month of disposal is not depreciated (unchanged from PR-2, awaiting the accountant).
- Migration 152 is rolled back before 151, and only while no VAT correction exists; the script is in its header. After corrections exist, roll back the code only: the previous version runs on this schema, but it does not count corrections.
