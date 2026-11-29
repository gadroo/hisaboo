import test from 'node:test';
import assert from 'node:assert/strict';
import { extractBill, candidateToPurchaseDraft } from '../web/biz/bill-extract.js';
import { newBizDraft } from '../web/biz/plan.js';
import { BusinessBook } from '../web/biz/book.js';
import { MemoryBizStore } from '../web/biz/store.js';

const CLEAN = `SHARMA TRADERS
12 Market Road, Pune
Invoice No: INV-2041        Date: 14/11/2026
Bill To: Mehta Stores

Item            Qty    Rate     Amount
Basmati Rice    10     90.00    900.00
Toor Dal        5.5    120.00   660.00
Sugar           2      45.50    91.00

Subtotal 1651.00
Total: 1651.00`;

test('clean bill text becomes lines, number, unambiguous date and a matching total', () => {
  const r = extractBill(CLEAN);
  assert.equal(r.fields.billNo.value, 'INV-2041');
  assert.equal(r.fields.date.value, '2026-11-14');
  assert.equal(r.fields.date.ambiguous, false, '14 cannot be a month');
  assert.deepEqual(r.lines.map(l => [l.description, l.qty, l.rate, l.amount]), [['Basmati Rice', '10', '90.00', '900.00'], ['Toor Dal', '5.5', '120.00', '660.00'], ['Sugar', '2', '45.50', '91.00']]);
  assert.equal(r.fields.totalPrinted.paise, 165100);
  assert.equal(r.computedTotalPaise, 165100);
  assert.equal(r.mismatchPaise, 0);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.fields.supplierName.value, 'SHARMA TRADERS');
  assert.equal(r.fields.supplierName.suggestion, true);
});

test('an ambiguous day/month date is never chosen for the user', () => {
  const r = extractBill(CLEAN.replace('14/11/2026', '03/04/2026'));
  assert.equal(r.fields.date.ambiguous, true);
  assert.equal(r.fields.date.value, '');
  assert.deepEqual(r.fields.date.options, ['2026-04-03', '2026-03-04']);
  assert.ok(r.warnings.some(w => /could be/.test(w)));
  const draft = candidateToPurchaseDraft(r, { itemsNamed: () => [], partiesNamed: () => [] }, newBizDraft);
  assert.equal(draft.date, '', 'draft date stays empty until the person chooses');
  assert.equal(extractBill('Invoice 5\nDate 5 March 2026\nWidget 1 10.00 10.00\nTotal 10.00').fields.date.value, '2026-03-05');
});

test('printed total mismatch and qty×rate mismatch are reported with the difference', () => {
  const r = extractBill(CLEAN.replace('Total: 1651.00', 'Total: 1751.00').replace('660.00', '690.00'));
  assert.equal(r.mismatchPaise, 1751_00 - 1681_00);
  assert.ok(r.warnings.some(w => /does not match the item lines/.test(w)));
  const bad = r.lines.find(l => l.description === 'Toor Dal');
  assert.ok(bad.flags.includes('qty×rate≠amount'));
  assert.equal(bad.expectedAmount, '660.00');
  assert.ok(r.warnings.some(w => /Toor Dal.*does not equal/.test(w)));
});

test('several different totals are flagged, tax lines are separated and reconciled', () => {
  const r = extractBill('Invoice No 7\nDate 2026-11-02\nPen 10 5.00 50.00\nPaper 2 25.00 50.00\nSubtotal 100.00\nCGST 9% 9.00\nSGST 9% 9.00\nTotal 118.00\nGrand Total 118.00');
  assert.equal(r.fields.totalPrinted.paise, 11800);
  assert.equal(r.taxPrintedPaise, 1800, 'CGST and SGST amounts are added; the 9% is a rate, not an amount');
  assert.equal(r.mismatchPaise, 0);
  const many = extractBill('Invoice 1\nA 1 10.00 10.00\nTotal 10.00\nGrand Total 12.00');
  assert.ok(many.warnings.some(w => /several totals/.test(w)));
  const view = { itemsNamed: () => [], partiesNamed: () => [] };
  const d = candidateToPurchaseDraft(r, view, newBizDraft);
  assert.equal(d.lines.at(-1).name, 'Tax as printed on the bill');
  assert.equal(d.lines.at(-1).rate, '18.00');
  assert.equal(d.source, 'ocr');
});

test('garbled OCR numbers are flagged, not repaired', () => {
  const r = extractBill('Invoice No 9\nDate 2026-11-02\nWidget 2 5O.00 100.00\nGadget 1 20.00 20.00\nTotal 120.00');
  assert.equal(r.lines.length, 1, 'a rate containing the letter O is not read as a number');
  assert.ok(r.warnings.some(w => /does not match the item lines|No item lines/.test(w)) || r.mismatchPaise !== 0);
  assert.equal(r.computedTotalPaise, 2000);
  assert.equal(r.mismatchPaise, 10000);
});

test('Devanagari digits, rupee signs and thousands separators are understood', () => {
  const r = extractBill('बिल नं: Invoice No: A-१२\nDate: १४-११-२०२६\nचावल ५ १,२०० ६,०००\nTotal: ₹ ६,०००.००');
  assert.equal(r.fields.billNo.value, 'A-12');
  assert.equal(r.fields.date.value, '2026-11-14');
  assert.equal(r.lines[0].amount, '6000');
  assert.equal(r.fields.totalPrinted.paise, 600000);
  assert.equal(r.mismatchPaise, 0);
});

test('empty or tiny text yields a clear message and no fabricated fields', () => {
  for (const text of ['', '  ', 'x']) {
    const r = extractBill(text);
    assert.deepEqual(r.lines, []);
    assert.equal(r.fields.totalPrinted, undefined);
    assert.match(r.warnings[0], /Almost no text/);
  }
  const noise = extractBill('~~~ ### ??? \n lorem ipsum dolor sit amet');
  assert.deepEqual(noise.lines, []);
  assert.ok(noise.warnings.length >= 2);
});

test('candidate → draft only suggests exact matches, never posts, and still needs every unknown filled', async () => {
  const store = new MemoryBizStore();
  const book = new BusinessBook(store);
  const sup = book.newDraft('party', { name: 'SHARMA TRADERS', customer: false, supplier: true });
  await book.confirm(sup, { confirmed: true, digest: (await book.preview(sup)).digest });
  const it = book.newDraft('item', { name: 'Sugar', unit: 'kg', tracked: true });
  await book.confirm(it, { confirmed: true, digest: (await book.preview(it)).digest });
  const before = store.entries.length;
  const draft = candidateToPurchaseDraft(extractBill(CLEAN), await book.view(), newBizDraft);
  assert.equal(draft.partyId, sup.id);
  assert.equal(draft.lines.find(l => l.name === 'Sugar').itemId, it.id);
  assert.equal(draft.lines.find(l => l.name === 'Toor Dal').itemId, '');
  assert.equal(draft.paidNow, '');
  const pv = await book.preview(draft);
  assert.equal(pv.valid, false);
  assert.ok(pv.errors.paidNow, 'amount paid now must still be entered by the person');
  assert.equal(store.entries.length, before, 'building a candidate wrote nothing');
});
