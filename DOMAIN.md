# hisaboo business domain (phase 2)

Personal wages and the business book are **separate bounded contexts**. Wages live in
IndexedDB `wage-notebook-v1` (store `events`) exactly as before; the business book lives in
`hisaboo-business-v1` (store `journal`). Nothing is migrated, copied or summed across them;
an employer name and a customer name are never the same identity.

## Journal entry (the only persisted business fact)
```
{ v:1, opId, docId, kind, revision, previousRevision, createdAt, status:'active'|'void', data }
```
`opId` is the idempotency key (store key). `docId` names the document; each correction or void is
a new revision of the same `docId` and old revisions stay readable. State is a pure fold over each
docId's **latest** revision; no balance, stock level or counter is stored.

| kind | meaning | key data |
|---|---|---|
| `profile` | the business (singleton docId `profile`) | name, address, phone, taxId text (unverified), invoicePrefix |
| `party` | customer and/or supplier | name, roles[], phone, address, note |
| `item` | catalog entry | name, unit, salePaise?, purchasePaise?, taxBp?, hsn, tracked |
| `sale` / `purchase` | invoice / bill | number, date, party snapshot, lines[] or amount-only, totals, note |
| `receipt` / `payment` | money in from customer / out to supplier | amountPaise, allocations[{docId,paise}], mode, note |
| `refund` | explicit cash returned (the only way cash moves back) | role, partyId, amountPaise |
| `stockAdjust` | audited stock movement | itemId, deltaQty3, reason (`opening`,`count`,`damage`,`correction`,`other`) |

## Units
* Money: integer paise (`MAX_PAISE` = 1e12). Parsed from text with <= 2 decimals, no exponent, no negatives.
* Quantity: integer milli-units (`qty3`), <= 3 decimals, > 0, <= 1e9 (one million units).
* Percent: integer basis points (`bp`), <= 2 decimals, 0–100 %.
* All products/divisions use BigInt then range-check to a safe integer (`mulDivHalfUp`, ties away from zero for positives = half-up).

## Arithmetic (per line, documented and tested)
```
gross    = halfUp(qty3 * ratePaise / 1000)
discount = flat paise  OR  halfUp(gross * discountBp / 10000)      (> gross is rejected, never clamped)
taxable  = gross - discount
tax      = halfUp(taxable * taxBp / 10000)    only if the user typed a tax rate (tax-exclusive prices only)
line     = taxable + tax
total    = sum of lines                       (no invoice-level re-rounding)
```
Tax rate and HSN are stored exactly as typed. No default rate, no lookup, no compliance claim.
Unknown amounts (rate, qty, amount received now) are **errors**, never 0. An explicit `0` is allowed.

## Atomic ownership
`BusinessBook.confirm()` is the single owner of document identity. In **one** store transaction it:
1. returns the earlier result if `opId` was already stored with the same payload (retry = `duplicate:true`), errors if payload differs;
2. checks `previousRevision` equals the latest revision (stale tab ⇒ error);
3. assigns the document number = next in the series computed from the journal *inside* the transaction (numbers survive revisions and voids; a failed confirm consumes none, a retry returns the same number);
4. folds the new entries into the state and rejects: negative stock for a tracked item (unless the entry carries the visible `allowNegativeStock` override), over-allocation, allocation to another party's, void, or wrong-kind document;
5. writes every entry (document, linked receipt, item + opening stock, import batch) or none.

Callers (UI, voice, OCR, import) only hold *drafts*. Voice/OCR/import sources are never given `confirm`.
`preview(draft)` returns a **digest** of the normalised values; `confirm` recomputes it and refuses a draft changed after preview.

## Direction and netting
Customer position: `owed = Σ active sales − Σ active receipts + Σ customer refunds`. Positive ⇒ "customer owes you"; negative ⇒ "advance / credit from customer".
Supplier position mirrors it with purchases/payments. A party with both roles shows two positions and they are never netted.
`outstanding(invoice) = total − Σ allocations from *active* receipts`; allocations to void documents or from void receipts count for nothing, so the money becomes unallocated credit.
**Void never creates a refund.** Voiding a paid sale reverses goods and the sale; the receipt stays and shows as customer credit until applied elsewhere or a `refund` is recorded.
A second void of the same revision is a stale-revision error / duplicate; stock is a fold so it cannot be reversed twice.

## Errors a caller must expect
`invalid draft` (field map), `duplicate operation (payload differs)`, `stale revision`, `insufficient stock`,
`over-allocation`, `journal invalid (writes blocked, nothing reset)`, `digest mismatch`, storage unavailable.

## Provider contracts (speech)
See `ARCHITECTURE_EXPANDED.md`. Domain code never imports provider modules or ids.

## Post-review invariants (review-1)
* Restore and import run `checkInvariants` over the merged journal: allocations never exceed an invoice total, roles/stock hold, and a document number is unique per series (kind + number). Restoring another book's backup whose numbers collide is REJECTED whole ("Nothing was changed"); numbers are never silently rewritten, so re-restoring the same backup stays idempotent.
* CSV: a cell that is a strict negative decimal (`-40.00`, from integer paise) is written as-is so statements stay machine-readable; every other cell starting with `= + - @ tab CR` is apostrophe-prefixed.
* OCR images: width/height are read from the file header and refused above 50 MP before the browser decodes anything.
* Wage-page voice wording (consent, notes, option labels) comes from `/api/voice/status` via `web/wage-voice-text.js`; consent resets when the destination (provider or browser) changes; a saved voice id is stored per TTS provider.

## Second fix pass (review-2)
* **Document numbers.** `PREFIX-SERIAL`, serial 1..999999999, zero-padded to 4 digits and never longer than 9. Every entry that ENTERS the journal (posting, import, restore) passes `validateNewEntry`: a recomputed backup checksum does not make `INV-99999999999999999999`, `INV-0000`, `INV-00042` or a purchase numbered `INV-…` acceptable, and the whole file is rejected before the transaction opens. Serial arithmetic is BigInt (`View.nextNumber`). When a valid series reaches `…-999999999` the next preview/confirm fails with "The INV invoice series is full … Choose a new invoice prefix in Settings", consuming nothing; a new profile prefix starts a fresh series at 0001. Non-sale series have fixed prefixes and say so. Entries already stored by an earlier build are still read (never hidden or reset); they only stop numbering until the prefix is changed.
* **Import duplicates.** A ledger row is identified by its REFERENCE. Rows (in the file or against saved documents) with the same date, party, type, amount AND non-empty reference are duplicates and the preview says so. Rows with no reference are never dropped as duplicates: repeated identical transactions are real; the preview flags a resemblance instead. Retrying one file is a no-op via the stable per-row operation id (`imp:<filehash>:<target>:<mapping>:<row>`); the preview shows "Already imported from this file".
* **Import confirmation is judged inside the transaction.** `confirmBatch` (1) requires the batch to equal the previewed digest, (2) returns the existing result if the batch was already applied (and refuses different contents under the same id), (3) re-plans the same file/mapping against the journal as it is now (`batch.replan`) and refuses with "Your book changed since you previewed this import" if the result differs (a party/item another tab created, a changed account), (4) runs the same invariants as any write. A hand-built batch without `replan` must present the `basis` fingerprint of the journal it was previewed against.
