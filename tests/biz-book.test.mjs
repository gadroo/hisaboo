import test from 'node:test';
import assert from 'node:assert/strict';
import { BusinessBook, parseBackup, BACKUP_FORMAT } from '../web/biz/book.js';
import { MemoryBizStore } from '../web/biz/store.js';
import { computeLine, computeTotals, normalizeLine } from '../web/biz/calc.js';
import { mulDivHalfUp, parseQty3, parseSignedQty3, parsePercentBp, formatQty3, parseRupees, MAX_PAISE, csvCell } from '../web/money.js';
import { sha256Text, canonical } from '../web/biz/sha256.js';

let tick = 0;
const fresh = () => {
  const store = new MemoryBizStore();
  const book = new BusinessBook(store, { now: () => new Date(Date.UTC(2026, 10, 29, 10, 0, tick++)).toISOString() });
  return { store, book };
};
const save = async (book, draft) => {
  const pv = await book.preview(draft);
  assert.ok(pv.valid, JSON.stringify([pv.errors, pv.blocking]));
  return book.confirm(draft, { confirmed: true, digest: pv.digest });
};
async function world({ stockQty = '10' } = {}) {
  const { store, book } = fresh();
  const cust = book.newDraft('party', { name: 'Asha Stores', customer: true });
  await save(book, cust);
  const supp = book.newDraft('party', { name: 'Mehta Traders', customer: false, supplier: true });
  await save(book, supp);
  const item = book.newDraft('item', { name: 'Rice 5kg', unit: 'bag', salePrice: '120', purchasePrice: '90', tracked: true, openingQty: stockQty });
  await save(book, item);
  const svc = book.newDraft('item', { name: 'Delivery', unit: 'trip', salePrice: '50', tracked: false });
  await save(book, svc);
  return { store, book, custId: cust.id, suppId: supp.id, itemId: item.id, svcId: svc.id };
}
const line = (itemId, qty, rate, extra = {}) => ({ itemId, name: 'Rice 5kg', unit: 'bag', qty, rate, discount: '', tax: '', hsn: '', ...extra });

test('empty start has no fabricated records', async () => {
  const { book } = fresh();
  const view = await book.view();
  assert.equal(view.parties().length, 0);
  assert.equal(view.items().length, 0);
  assert.equal(view.entries.length, 0);
  assert.deepEqual(view.summary().receivable, { owedPaise: 0, advancePaise: 0, accounts: 0 });
});

test('fixed-point quantity and money parsing rejects unsafe or ambiguous text', () => {
  assert.equal(parseQty3('2.5'), 2500);
  assert.equal(parseQty3('०.२५०'), 250);
  assert.equal(parseQty3('1,000.125'), 1000125);
  for (const bad of ['', '0', '0.000', '-1', '1e3', '1.2345', 'abc', '1000000.001', '99999999999999999999']) assert.throws(() => parseQty3(bad), undefined, bad);
  assert.equal(parseSignedQty3('-2.25'), -2250);
  assert.throws(() => parseSignedQty3('0'));
  assert.equal(parsePercentBp('12.5'), 1250);
  assert.throws(() => parsePercentBp('100.01'));
  assert.equal(formatQty3(2500), '2.5');
  assert.equal(formatQty3(-1), '-0.001');
  assert.throws(() => parseRupees('1e5'));
  assert.throws(() => parseRupees('-5'));
});

test('rounding is half-up from exact BigInt products, and overflow is rejected', () => {
  assert.equal(mulDivHalfUp(1500, 1, 1000), 2, '1.5 units at ₹0.01 ties up');
  assert.equal(mulDivHalfUp(1499, 1, 1000), 1);
  assert.equal(computeLine({ qty3: 2500, ratePaise: 12000 }).grossPaise, 30000);
  assert.equal(computeLine({ qty3: 333, ratePaise: 10001 }).grossPaise, 3330, '0.333 × 100.01 = 33.30333 → 33.30');
  // 33.33% of 100.00 = 33.33 exactly; 12.5% of 0.05 = 0.00625 → rounds to 0.01
  assert.equal(computeLine({ qty3: 1000, ratePaise: 10000, discountBp: 3333 }).discountPaise, 3333);
  assert.equal(computeLine({ qty3: 1000, ratePaise: 5, discountBp: 1250 }).discountPaise, 1);
  assert.throws(() => mulDivHalfUp(MAX_PAISE, MAX_PAISE, 1), /range/);
  assert.throws(() => computeLine({ qty3: 1_000_000_000, ratePaise: MAX_PAISE }), /range/);
  assert.throws(() => mulDivHalfUp(2 ** 53, 1, 1));
  // float-unsafe product stays exact
  assert.equal(mulDivHalfUp(999_999_999, 999_999_999, 1_000_000_000), 999_999_998);
});

test('discount cap: 100% equals gross, flat above gross is rejected, never clamped', () => {
  assert.equal(computeLine({ qty3: 3000, ratePaise: 3333, discountBp: 10000 }).totalPaise, 0);
  assert.equal(computeLine({ qty3: 1000, ratePaise: 5000, discountPaise: 5000 }).taxablePaise, 0);
  assert.throws(() => computeLine({ qty3: 1000, ratePaise: 5000, discountPaise: 5001 }), /discount/i);
  const bad = normalizeLine({ name: 'x', qty: '1', rate: '50', discount: '50.01' }, 0);
  assert.ok(bad.errors['lines.0.rate'] || bad.errors['lines.0.discount']);
  assert.throws(() => computeLine({ qty3: 1000, ratePaise: 100, discountBp: 10001 }));
});

test('tax is per line on the taxable value, only when typed, and the total is the sum of lines', () => {
  const a = computeLine({ qty3: 1000, ratePaise: 1050, taxBp: 1200 }); // 10.50 × 12% = 1.26
  assert.deepEqual([a.taxPaise, a.totalPaise], [126, 1176]);
  const b = computeLine({ qty3: 1000, ratePaise: 1050, taxBp: 1250 }); // 1.3125 → 1.31
  assert.equal(b.taxPaise, 131);
  const none = computeLine({ qty3: 1000, ratePaise: 1050 });
  assert.equal(none.taxPaise, 0);
  const totals = computeTotals([a, b]);
  assert.equal(totals.totalPaise, a.totalPaise + b.totalPaise);
});

test('missing quantity, price and amount received now are errors, never zero', async () => {
  const { book, custId, itemId } = await world();
  const draft = book.newDraft('sale', { partyId: custId, lines: [{ itemId, name: 'Rice 5kg', unit: 'bag', qty: '', rate: '', discount: '', tax: '', hsn: '' }] });
  const pv = await book.preview(draft);
  assert.equal(pv.valid, false);
  assert.ok(pv.errors['lines.0.qty'] && pv.errors['lines.0.rate'] && pv.errors.paidNow);
  const ok = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '0')], paidNow: '' });
  assert.ok((await book.preview(ok)).errors.paidNow, 'blank received amount is not 0');
  assert.equal((await book.preview({ ...ok, paidNow: '0' })).valid, true, 'explicit 0 price and 0 received are allowed');
});

test('opening stock is an auditable movement and party/item identities are explicit', async () => {
  const { book, itemId } = await world();
  const view = await book.view();
  assert.equal(view.stock(itemId), 10000);
  const moves = view.movements(itemId);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].type, 'adjust:opening');
  const hist = view.history(`${itemId}:open`);
  assert.equal(hist.length, 1);
  assert.equal(view.items().length, 2);
  assert.equal(view.stock((await book.view()).items().find(i => i.latest.data.name === 'Delivery').docId), 0);
});

test('same-name parties need explicit confirmation; Hindi and Latin spellings are never merged', async () => {
  const { book } = await world();
  const dup = book.newDraft('party', { name: '  asha   STORES ' });
  const pv = await book.preview(dup);
  assert.equal(pv.valid, false);
  assert.match(pv.errors.name, /already exists/);
  await save(book, { ...dup, allowDuplicateName: true });
  const hindi = book.newDraft('party', { name: 'आशा स्टोर्स' });
  const pv2 = await book.preview(hindi);
  assert.equal(pv2.valid, true, 'a different script is a different name, no silent merge');
  assert.equal(pv2.warnings.length, 0);
  assert.equal((await book.view()).partiesNamed('Asha Stores').length, 2);
});

test('sale with partial receipt: number, linked receipt, stock, receivable and outstanding', async () => {
  const { book, custId, itemId } = await world();
  const sale = book.newDraft('sale', { partyId: custId, date: '2026-11-20', lines: [line(itemId, '2.5', '120', { discount: '10%', tax: '5' })], paidNow: '100' });
  const pv = await book.preview(sale);
  // gross 300.00, discount 30.00, taxable 270.00, tax 13.50 -> 283.50
  assert.equal(pv.summary.totals.totalPaise, 28350);
  assert.equal(pv.summary.balanceDuePaise, 18350);
  assert.equal(pv.effects.stock[0].afterQty3, 7500);
  assert.equal(pv.nextNumbers[0].number, 'INV-0001');
  const res = await book.confirm(sale, { confirmed: true, digest: pv.digest });
  assert.equal(res.duplicate, false);
  assert.deepEqual(res.docs.map(d => d.kind), ['sale', 'receipt']);
  const view = await book.view();
  assert.equal(view.stock(itemId), 7500);
  assert.equal(view.outstanding(sale.id), 18350);
  const pos = view.position(custId);
  assert.equal(pos.customer.balancePaise, 18350);
  assert.equal(pos.supplier.balancePaise, 0);
  assert.equal(view.get(`${sale.id}:r`).latest.data.allocations[0].paise, 10000);
  assert.equal(view.get(sale.id).latest.data.number, 'INV-0001');
  assert.equal(view.get(`${sale.id}:r`).latest.data.number, 'RCT-0001');
});

test('retry of a confirmed operation returns the same documents with no second effect', async () => {
  const { book, custId, itemId } = await world();
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '120')], paidNow: '0' });
  const pv = await book.preview(sale);
  const first = await book.confirm(sale, { confirmed: true, digest: pv.digest });
  const second = await book.confirm(sale, { confirmed: true, digest: pv.digest });
  assert.equal(second.duplicate, true);
  assert.deepEqual(second.docs, first.docs);
  const view = await book.view();
  assert.equal(view.stock(itemId), 9000);
  assert.equal(view.list('sale').length, 1);
  await assert.rejects(book.confirm({ ...sale, lines: [line(itemId, '2', '120')] }, { confirmed: true, digest: '0'.repeat(64) }), /already saved with different/);
});

test('confirmation requires explicit confirm and the reviewed digest; edits after preview are refused', async () => {
  const { book, custId, itemId, store } = await world();
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '120')], paidNow: '0' });
  const pv = await book.preview(sale);
  const before = store.entries.length;
  await assert.rejects(book.confirm(sale, { digest: pv.digest }), /explicitly confirm/);
  await assert.rejects(book.confirm(sale, { confirmed: true }), /Review the details/);
  await assert.rejects(book.confirm({ ...sale, lines: [line(itemId, '3', '120')] }, { confirmed: true, digest: pv.digest }), /changed after you reviewed/);
  await assert.rejects(book.confirm({ ...sale, paidNow: '5' }, { confirmed: true, digest: pv.digest }), /changed after you reviewed/);
  assert.equal(store.entries.length, before, 'nothing was written');
});

test('stale revision: the second correction from the same base is refused', async () => {
  const { book, custId, itemId } = await world();
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '120')], paidNow: '0' });
  await save(book, sale);
  const a = await book.editDraft(sale.id);
  const b = await book.editDraft(sale.id);
  a.lines[0].qty = '2';
  b.lines[0].qty = '3';
  await save(book, a);
  const pv = await book.preview(b);
  assert.equal(pv.valid, false);
  assert.match(pv.errors._, /changed in another tab/);
  await assert.rejects(book.confirm(b, { confirmed: true, digest: '0'.repeat(64) }), /changed in another tab/);
  const view = await book.view();
  assert.equal(view.get(sale.id).latest.revision, 2);
  assert.equal(view.get(sale.id).latest.data.number, 'INV-0001', 'number is stable across revisions');
  assert.equal(view.stock(itemId), 8000);
  assert.equal(view.history(sale.id).length, 2);
});

test('concurrent sales of the last units: exactly one wins, stock never goes negative', async () => {
  const { book, custId, itemId } = await world({ stockQty: '3' });
  const mk = qty => book.newDraft('sale', { partyId: custId, lines: [line(itemId, qty, '120')], paidNow: '0' });
  const [d1, d2] = [mk('2'), mk('2')];
  const [p1, p2] = [await book.preview(d1), await book.preview(d2)];
  const results = await Promise.allSettled([book.confirm(d1, { confirmed: true, digest: p1.digest }), book.confirm(d2, { confirmed: true, digest: p2.digest })]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /Not enough stock/);
  const view = await book.view();
  assert.equal(view.stock(itemId), 1000);
  assert.equal(view.list('sale').length, 1);
});

test('concurrent confirms get distinct, gapless numbers', async () => {
  const { book, custId, svcId } = await world();
  const drafts = [1, 2, 3].map(() => book.newDraft('sale', { partyId: custId, lines: [line(svcId, '1', '50', { name: 'Delivery', unit: 'trip' })], paidNow: '0' }));
  const previews = [];
  for (const d of drafts) previews.push(await book.preview(d));
  await Promise.all(drafts.map((d, i) => book.confirm(d, { confirmed: true, digest: previews[i].digest })));
  const numbers = (await book.view()).list('sale').map(doc => doc.latest.data.number).sort();
  assert.deepEqual(numbers, ['INV-0001', 'INV-0002', 'INV-0003']);
});

test('negative stock is refused unless the document carries a visible override', async () => {
  const { book, custId, itemId } = await world({ stockQty: '1' });
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '2', '120')], paidNow: '0' });
  const pv = await book.preview(sale);
  assert.equal(pv.valid, false);
  assert.match(pv.blocking[0], /Not enough stock/);
  const allowed = { ...sale, allowNegativeStock: true };
  const pv2 = await book.preview(allowed);
  assert.equal(pv2.valid, true);
  assert.ok(pv2.warnings.some(w => /Negative stock is explicitly allowed/.test(w)));
  await book.confirm(allowed, { confirmed: true, digest: pv2.digest });
  const view = await book.view();
  assert.equal(view.stock(itemId), -1000);
  assert.equal(view.get(sale.id).latest.data.allowNegativeStock, true);
  // untracked/service items never block
  const svc = (await book.view()).items().find(i => !i.latest.data.tracked);
  const s2 = book.newDraft('sale', { partyId: custId, lines: [line(svc.docId, '500', '50', { name: 'Delivery' })], paidNow: '0' });
  assert.equal((await book.preview(s2)).valid, true);
});

test('stock adjustments are audited and cannot drive tracked stock negative silently', async () => {
  const { book, itemId } = await world();
  await save(book, book.newDraft('stockAdjust', { itemId, qty: '-4.5', reason: 'damage', note: 'water damage' }));
  assert.equal((await book.view()).stock(itemId), 5500);
  const over = book.newDraft('stockAdjust', { itemId, qty: '-6', reason: 'count' });
  const pv = await book.preview(over);
  assert.equal(pv.valid, false);
  const move = (await book.view()).movements(itemId);
  assert.deepEqual(move.map(m => m.type), ['adjust:opening', 'adjust:damage']);
  const svc = (await book.view()).items().find(i => !i.latest.data.tracked);
  assert.match((await book.preview(book.newDraft('stockAdjust', { itemId: svc.docId, qty: '1' }))).errors.itemId, /does not track stock/);
});

test('purchase: incoming stock and supplier payable, labelled separately from receivable', async () => {
  const { book, custId, suppId, itemId } = await world();
  const purchase = book.newDraft('purchase', { partyId: suppId, reference: 'S-91', lines: [line(itemId, '20', '90')], paidNow: '500' });
  await save(book, purchase);
  const view = await book.view();
  assert.equal(view.stock(itemId), 30000);
  const pos = view.position(suppId);
  assert.equal(pos.supplier.balancePaise, 180000 - 50000);
  assert.equal(pos.customer.balancePaise, 0);
  assert.equal(view.get(purchase.id).latest.data.number, 'PUR-0001');
  assert.equal(view.get(purchase.id).latest.data.reference, 'S-91');
  // a customer-only party cannot be billed as supplier
  const wrong = await book.preview(book.newDraft('purchase', { partyId: custId, lines: [line(itemId, '1', '1')], paidNow: '0' }));
  assert.match(wrong.errors.partyId, /not a supplier/);
});

test('a party that is both customer and supplier shows two positions that are never netted', async () => {
  const { book, itemId } = await world();
  const both = book.newDraft('party', { name: 'Kiran Agro', customer: true, supplier: true });
  await save(book, both);
  await save(book, book.newDraft('sale', { partyId: both.id, lines: [line(itemId, '1', '1000')], paidNow: '0' }));
  await save(book, book.newDraft('purchase', { partyId: both.id, lines: [line(itemId, '1', '400')], paidNow: '0' }));
  const pos = (await book.view()).position(both.id);
  assert.equal(pos.customer.balancePaise, 100000);
  assert.equal(pos.supplier.balancePaise, 40000);
  const sum = (await book.view()).summary();
  assert.equal(sum.receivable.owedPaise, 100000);
  assert.equal(sum.payable.owedPaise, 40000);
});

test('receipts allocate oldest-first, extra stays an advance, and over-allocation is refused', async () => {
  const { book, custId, svcId } = await world();
  const inv = async (date, amt) => { const d = book.newDraft('sale', { partyId: custId, date, lines: [line(svcId, '1', amt, { name: 'Delivery' })], paidNow: '0' }); await save(book, d); return d.id; };
  const a = await inv('2026-11-01', '300');
  const b = await inv('2026-11-05', '200');
  const receipt = book.newDraft('receipt', { partyId: custId, amount: '600', allocMode: 'oldest' });
  const pv = await book.preview(receipt);
  assert.deepEqual(pv.summary.allocations.map(x => [x.docId, x.paise]), [[a, 30000], [b, 20000]]);
  assert.equal(pv.summary.unallocatedPaise, 10000);
  assert.ok(pv.warnings.some(w => /advance/.test(w)));
  await save(book, receipt);
  const view = await book.view();
  assert.equal(view.outstanding(a), 0);
  assert.equal(view.outstanding(b), 0);
  const pos = view.position(custId).customer;
  assert.equal(pos.balancePaise, -10000, 'advance from customer, not debt');
  assert.equal(pos.unallocatedPaise, 10000);
  const manual = book.newDraft('receipt', { partyId: custId, amount: '50', allocMode: 'manual', allocations: [{ docId: a, amount: '50' }] });
  assert.match((await book.preview(manual)).errors['allocations.0'], /not open/);
  const none = book.newDraft('receipt', { partyId: custId, amount: '75', allocMode: 'none' });
  await save(book, none);
  assert.equal((await book.view()).position(custId).customer.balancePaise, -17500);
});

test('manual allocation cannot exceed the outstanding amount or the receipt', async () => {
  const { book, custId, svcId } = await world();
  const d = book.newDraft('sale', { partyId: custId, lines: [line(svcId, '1', '100', { name: 'Delivery' })], paidNow: '0' });
  await save(book, d);
  const over = book.newDraft('receipt', { partyId: custId, amount: '500', allocMode: 'manual', allocations: [{ docId: d.id, amount: '150' }] });
  assert.match((await book.preview(over)).errors['allocations.0'], /outstanding/);
  const sum = book.newDraft('receipt', { partyId: custId, amount: '30', allocMode: 'manual', allocations: [{ docId: d.id, amount: '40' }] });
  assert.ok((await book.preview(sum)).errors.allocations);
});

test('voiding a paid sale reverses goods and the sale but never invents a refund', async () => {
  const { book, custId, itemId } = await world();
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '2', '120')], paidNow: '100' });
  await save(book, sale);
  let view = await book.view();
  assert.equal(view.stock(itemId), 8000);
  assert.equal(view.position(custId).customer.balancePaise, 14000);
  const rev = view.get(sale.id).latest.revision;
  const voidDraft = book.newDraft('void', { targetId: sale.id, baseRevision: rev, reason: 'wrong party' });
  const pv = await book.preview(voidDraft);
  assert.ok(pv.warnings.some(w => /does NOT refund/.test(w)));
  const res = await book.confirm(voidDraft, { confirmed: true, digest: pv.digest });
  assert.equal(res.docs[0].status, 'void');
  view = await book.view();
  assert.equal(view.stock(itemId), 10000, 'goods are back');
  assert.equal(view.get(`${sale.id}:r`).latest.status, 'active', 'the real receipt is untouched');
  const pos = view.position(custId).customer;
  assert.equal(pos.invoicedPaise, 0);
  assert.equal(pos.settledPaise, 10000);
  assert.equal(pos.balancePaise, -10000, 'held as customer credit, no cash refund recorded');
  assert.equal(pos.unallocatedPaise, 10000, 'allocation to a void invoice counts for nothing');
  assert.equal(view.outstanding(sale.id), 0);
  assert.equal(view.list('refund').length, 0);
  assert.equal(view.history(sale.id).length, 2);
  assert.equal(view.get(sale.id).latest.data.number, 'INV-0001', 'void numbers stay used');
  // the credit can be settled by an explicit refund, bounded by what is held
  const tooMuch = book.newDraft('refund', { partyId: custId, role: 'customer', amount: '150' });
  assert.match((await book.preview(tooMuch)).errors.amount, /more than the advance/);
  await save(book, book.newDraft('refund', { partyId: custId, role: 'customer', amount: '100' }));
  assert.equal((await book.view()).position(custId).customer.balancePaise, 0);
});

test('double void and void retries do not double-adjust stock', async () => {
  const { book, custId, itemId } = await world();
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '4', '120')], paidNow: '0' });
  await save(book, sale);
  const rev = (await book.view()).get(sale.id).latest.revision;
  const v1 = book.newDraft('void', { targetId: sale.id, baseRevision: rev, reason: 'cancelled' });
  const pv = await book.preview(v1);
  await book.confirm(v1, { confirmed: true, digest: pv.digest });
  const retry = await book.confirm(v1, { confirmed: true, digest: pv.digest });
  assert.equal(retry.duplicate, true);
  const v2 = book.newDraft('void', { targetId: sale.id, baseRevision: rev, reason: 'again' });
  const pv2 = await book.preview(v2);
  assert.equal(pv2.valid, false);
  assert.match(pv2.errors._, /already void/);
  const v3 = book.newDraft('void', { targetId: sale.id, baseRevision: rev + 1, reason: 'again' });
  assert.match((await book.preview(v3)).errors._, /already void/);
  assert.equal((await book.view()).stock(itemId), 10000);
  const edit = await book.view().then(v => v.get(sale.id));
  assert.equal(edit.latest.status, 'void');
  await assert.rejects(book.editDraft(sale.id), /void/);
});

test('voiding a receipt re-opens the invoice; its allocation is ignored for outstanding and receivable', async () => {
  const { book, custId, svcId } = await world();
  const d = book.newDraft('sale', { partyId: custId, lines: [line(svcId, '1', '400', { name: 'Delivery' })], paidNow: '150' });
  await save(book, d);
  let view = await book.view();
  assert.equal(view.outstanding(d.id), 25000);
  const rc = view.get(`${d.id}:r`);
  const vd = book.newDraft('void', { targetId: rc.docId, baseRevision: rc.latest.revision, reason: 'cheque bounced' });
  await save(book, vd);
  view = await book.view();
  assert.equal(view.outstanding(d.id), 40000);
  assert.equal(view.position(custId).customer.balancePaise, 40000);
  assert.equal(view.position(custId).customer.unallocatedPaise, 0);
});

test('voiding a purchase that would strand sold stock needs the explicit override', async () => {
  const { book, custId, suppId, itemId } = await world({ stockQty: '0' });
  const buy = book.newDraft('purchase', { partyId: suppId, lines: [line(itemId, '5', '90')], paidNow: '0' });
  await save(book, buy);
  await save(book, book.newDraft('sale', { partyId: custId, lines: [line(itemId, '4', '120')], paidNow: '0' }));
  const rev = (await book.view()).get(buy.id).latest.revision;
  const v = book.newDraft('void', { targetId: buy.id, baseRevision: rev, reason: 'returned' });
  const pv = await book.preview(v);
  assert.equal(pv.valid, false);
  assert.match(pv.blocking[0], /Not enough stock/);
  assert.equal((await book.preview({ ...v, allowNegativeStock: true })).valid, true);
});

test('failed atomic commit writes nothing and consumes no number; the retry gets the same number', async () => {
  const { book, store, custId, itemId } = await world();
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '120')], paidNow: '50' });
  const pv = await book.preview(sale);
  const before = store.entries.length;
  store.faultAfterAdds = 1; // the sale is written, then the linked receipt fails
  await assert.rejects(book.confirm(sale, { confirmed: true, digest: pv.digest }), /Injected/);
  assert.equal(store.entries.length, before);
  assert.equal((await book.view()).stock(itemId), 10000);
  store.faultAfterAdds = null;
  const res = await book.confirm(sale, { confirmed: true, digest: pv.digest });
  assert.equal(res.duplicate, false);
  assert.equal(res.docs[0].number, 'INV-0001');
  assert.equal((await book.view()).stock(itemId), 9000);
});

test('a corrupt journal blocks reads and writes and nothing is reset', async () => {
  const { book, store, custId, itemId } = await world();
  const sale = book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '120')], paidNow: '0' });
  const pv = await book.preview(sale);
  const snapshot = JSON.stringify(store.entries);
  store.entries.find(e => e.kind === 'party').data.roles = [];
  const tampered = JSON.stringify(store.entries);
  await assert.rejects(book.view(), /not valid/);
  await assert.rejects(book.confirm(sale, { confirmed: true, digest: pv.digest }), /not valid/);
  assert.equal(JSON.stringify(store.entries), tampered, 'data left exactly as found');
  assert.notEqual(snapshot, tampered);
  const s2 = new MemoryBizStore(JSON.parse(snapshot));
  const b2 = new BusinessBook(s2);
  const e = s2.entries.find(x => x.kind === 'sale' || x.kind === 'item');
  e.data.name = 'x'.repeat(500);
  await assert.rejects(b2.view(), /not valid/);
});

test('an inflated saved total or a missing revision is detected', async () => {
  const { book, store, custId, itemId } = await world();
  await save(book, book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '120')], paidNow: '0' }));
  const ok = JSON.stringify(store.entries);
  const sale = store.entries.find(e => e.kind === 'sale');
  sale.data.totalPaise += 1;
  await assert.rejects(book.view(), /total does not match/);
  store.entries = JSON.parse(ok);
  store.entries.find(e => e.kind === 'sale').revision = 2;
  store.entries.find(e => e.kind === 'sale').previousRevision = 1;
  await assert.rejects(book.view(), /history is incomplete/);
});

test('amount-only entries need an amount and never touch stock', async () => {
  const { book, custId, itemId } = await world();
  assert.match((await book.preview(book.newDraft('sale', { partyId: custId, paidNow: '0' }))).errors.amount, /amount/);
  const d = book.newDraft('sale', { partyId: custId, amount: '2500.50', paidNow: '0', note: 'old udhaar' });
  await save(book, d);
  const view = await book.view();
  assert.equal(view.position(custId).customer.balancePaise, 250050);
  assert.equal(view.stock(itemId), 10000);
});

test('party role cannot be dropped while documents depend on it; item tracking cannot change', async () => {
  const { book, custId, itemId, svcId } = await world();
  await save(book, book.newDraft('sale', { partyId: custId, lines: [line(svcId, '1', '10', { name: 'Delivery' })], paidNow: '0' }));
  const edit = await book.editDraft(custId);
  edit.customer = false; edit.supplier = true;
  const pv = await book.preview(edit);
  assert.equal(pv.valid, false);
  assert.match(pv.blocking[0], /still has customer documents/);
  const it = await book.editDraft(itemId);
  it.tracked = false;
  assert.match((await book.preview(it)).errors.tracked, /cannot change/);
});

test('backup/restore round-trips, is idempotent, and rejects corrupt, oversized or foreign files', async () => {
  const { book, custId, itemId } = await world();
  await save(book, book.newDraft('sale', { partyId: custId, lines: [line(itemId, '1', '120')], paidNow: '20' }));
  const text = await book.backup();
  const parsed = JSON.parse(text);
  assert.equal(parsed.format, BACKUP_FORMAT);
  const target = new BusinessBook(new MemoryBizStore());
  const pre = await target.previewRestore(text);
  assert.equal(pre.toAdd.length, parsed.contexts[0].entryCount);
  const r1 = await target.restore(text, { confirmed: true });
  assert.equal(r1.added, parsed.contexts[0].entryCount);
  const r2 = await target.restore(text, { confirmed: true });
  assert.deepEqual([r2.added, r2.duplicate], [0, true]);
  assert.equal((await target.view()).entries.length, parsed.contexts[0].entryCount);
  await assert.rejects(target.restore(text), /explicitly confirm/);
  // corrupt checksum
  const broken = JSON.parse(text); broken.contexts[0].payload.entries[0].data.name = 'Tampered';
  assert.throws(() => parseBackup(JSON.stringify(broken)), /checksum/);
  // consistent checksum but invalid entry shape (extra field)
  const extra = JSON.parse(text); extra.contexts[0].payload.entries[0].evil = 1;
  extra.contexts[0].sha256 = sha256Text(canonical({ entries: extra.contexts[0].payload.entries }));
  assert.throws(() => parseBackup(JSON.stringify(extra)), /unexpected fields/);
  assert.throws(() => parseBackup('{not json'), /not valid JSON/);
  assert.throws(() => parseBackup(JSON.stringify({ format: 'wage-notebook-v1', events: [] })), /wage notebook/);
  assert.throws(() => parseBackup('x'.repeat(26 * 1024 * 1024)), /25 MB/);
  assert.throws(() => parseBackup(JSON.stringify({ format: BACKUP_FORMAT, contexts: [] })), /no business data/);
  // conflicting same-id entry is refused wholesale and nothing is half-restored
  const conflict = JSON.parse(text); const e0 = conflict.contexts[0].payload.entries[0]; e0.data.name = 'Changed';
  conflict.contexts[0].sha256 = sha256Text(canonical({ entries: conflict.contexts[0].payload.entries }));
  await assert.rejects(target.restore(JSON.stringify(conflict), { confirmed: true }), /conflict/);
});

test('restore runs the domain invariants: no duplicate numbers, no over-allocated receipts', async () => {
  // book A and book B each issued INV-0001 for different documents
  const a = await world(); await save(a.book, a.book.newDraft('sale', { partyId: a.custId, lines: [line(a.itemId, '1', '120')], paidNow: '0' }));
  const b = await world(); await save(b.book, b.book.newDraft('sale', { partyId: b.custId, lines: [line(b.itemId, '1', '120')], paidNow: '0' }));
  const textA = await a.book.backup();
  const before = (await b.book.view()).entries.length;
  await assert.rejects(b.book.restore(textA, { confirmed: true }), /INV-0001|already used|conflict/);
  assert.equal((await b.book.view()).entries.length, before); // nothing half-restored
  // crafted backup with a recomputed checksum and a receipt allocated beyond the invoice total
  const w = await world(); const sale = w.book.newDraft('sale', { partyId: w.custId, lines: [line(w.itemId, '1', '120')], paidNow: '0' }); await save(w.book, sale);
  const saleEntry = JSON.parse(await w.book.backup()).contexts[0].payload.entries.find(e => e.kind === 'sale');
  await save(w.book, w.book.newDraft('receipt', { partyId: w.custId, amount: '50', allocMode: 'manual', allocations: [{ docId: saleEntry.docId, amount: '50' }] }));
  const tampered = JSON.parse(await w.book.backup());
  const tEntries = tampered.contexts[0].payload.entries;
  const rEntry = tEntries.find(e => e.kind === 'receipt');
  rEntry.data.amountPaise = 999999; rEntry.data.allocations[0].paise = 999999;
  const good2 = tampered; good2.contexts[0].sha256 = sha256Text(canonical({ entries: tEntries }));
  const target = new BusinessBook(new MemoryBizStore());
  await assert.rejects(target.restore(JSON.stringify(good2), { confirmed: true }), /paid more than its total/);
  assert.equal((await target.view()).entries.length, 0);
});
test('prototype pollution payloads cannot enter state or Object.prototype', async () => {
  const { book } = fresh();
  const hostile = '{"format":"hisaboo-backup-v1","contexts":[{"name":"business","format":"hisaboo-business-v1","sha256":"x","payload":{"entries":[{"__proto__":{"polluted":1},"opId":"a"}]}}]}';
  assert.throws(() => parseBackup(hostile));
  const poisonedDraft = JSON.parse('{"id":"d1","kind":"party","name":"X","customer":true,"__proto__":{"polluted":true},"constructor":{"prototype":{"p2":1}}}');
  const pv = await book.preview({ ...book.newDraft('party'), ...poisonedDraft, id: 'd1' });
  assert.equal({}.polluted, undefined);
  assert.equal({}.p2, undefined);
  assert.ok(pv.valid);
  const entry = (await (async () => { await book.confirm({ ...book.newDraft('party'), ...poisonedDraft, id: 'd1' }, { confirmed: true, digest: pv.digest }); return (await book.view()).entries[0]; })());
  assert.equal(Object.hasOwn(entry.data, 'polluted'), false);
});

test('summaries keep receivable, payable and stock separate and derive from the journal', async () => {
  const { book, custId, suppId, itemId } = await world();
  await save(book, book.newDraft('sale', { partyId: custId, date: '2026-11-10', lines: [line(itemId, '2', '100')], paidNow: '50' }));
  await save(book, book.newDraft('purchase', { partyId: suppId, date: '2026-11-12', lines: [line(itemId, '1', '90')], paidNow: '0' }));
  const s = (await book.view()).summary();
  assert.equal(s.sales, 20000);
  assert.equal(s.purchases, 9000);
  assert.equal(s.receipts, 5000);
  assert.equal(s.receivable.owedPaise, 15000);
  assert.equal(s.payable.owedPaise, 9000);
  const ranged = (await book.view()).summary({ from: '2026-11-11' });
  assert.equal(ranged.sales, 0);
  assert.equal(ranged.purchases, 9000);
});

test('csv cells neutralise formulas and quotes', () => {
  assert.equal(csvCell('=1+1'), `"'=1+1"`);
  assert.equal(csvCell('@SUM(A1)'), `"'@SUM(A1)"`);
  assert.equal(csvCell('+91 99999'), `"'+91 99999"`);
  assert.equal(csvCell('-40.00'), '"-40.00"'); // strict signed decimal stays numeric
  assert.equal(csvCell('-5'), '"-5"');
  assert.equal(csvCell('-1+1'), `"'-1+1"`);
  assert.equal(csvCell('-5 cmd'), `"'-5 cmd"`);
  assert.equal(csvCell('-5\n'), `"-5 "`.replace('-5 ', `'-5 `));
  assert.equal(csvCell('\tcmd'), `"'\tcmd"`);
  assert.equal(csvCell('say "hi"\nnow'), '"say ""hi"" now"');
});

test('the business database never shares a name with the wage notebook', async () => {
  const { BUSINESS_DB } = await import('../web/biz/store.js');
  const { STORAGE_NAME } = await import('../web/core.js');
  assert.notEqual(BUSINESS_DB, STORAGE_NAME);
  assert.equal(STORAGE_NAME, 'wage-notebook-v1');
});
