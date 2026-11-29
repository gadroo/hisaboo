import test from 'node:test';
import assert from 'node:assert/strict';
import { BusinessBook, parseBackup } from '../web/biz/book.js';
import { MemoryBizStore } from '../web/biz/store.js';
import { sha256Text, canonical } from '../web/biz/sha256.js';

// Document-number safety (review finding 2): a backup with a recomputed checksum must not be able to plant a number that
// permanently blocks later sales; a full series is a specific, recoverable error; failures consume no number.
let tick = 0;
const fresh = (entries = []) => { const store = new MemoryBizStore(entries); return { store, book: new BusinessBook(store, { now: () => new Date(Date.UTC(2026, 10, 29, 10, 0, tick++)).toISOString() }) }; };
const save = async (book, draft) => { const pv = await book.preview(draft); assert.ok(pv.valid, JSON.stringify([pv.errors, pv.blocking])); return book.confirm(draft, { confirmed: true, digest: pv.digest }); };
const line = (itemId, qty, rate) => ({ itemId, name: 'Rice', unit: 'kg', qty, rate, discount: '', discountMode: 'amount', taxPct: '', hsn: '', tracked: true });
async function world() {
  const { store, book } = fresh();
  const cust = book.newDraft('party', { name: 'Asha Stores', customer: true }); await save(book, cust);
  const item = book.newDraft('item', { name: 'Rice', unit: 'kg', salePaise: '', tracked: false }); await save(book, item);
  return { store, book, custId: cust.id, itemId: item.id };
}
const reseal = (backup) => { backup.contexts[0].sha256 = sha256Text(canonical({ entries: backup.contexts[0].payload.entries })); return JSON.stringify(backup); };
async function craftedBackup(number) {
  const w = await world();
  await save(w.book, w.book.newDraft('sale', { partyId: w.custId, lines: [line(w.itemId, '1', '120')], paidNow: '0' }));
  const backup = JSON.parse(await w.book.backup());
  backup.contexts[0].payload.entries.find(e => e.kind === 'sale').data.number = number;
  return reseal(backup);
}
const sale = (w, qty = '1') => w.book.newDraft('sale', { partyId: w.custId, lines: [line(w.itemId, qty, '120')], paidNow: '0' });

for (const bad of ['INV-99999999999999999999', 'INV-1000000000', 'INV-0000', 'INV-00042', 'INV-', 'inv 0001', 'INV-12345678901']) {
  test(`restore rejects a crafted sale number ${JSON.stringify(bad)} atomically, and a normal sale still works afterwards`, async () => {
    const text = await craftedBackup(bad);
    const w = await world();
    const before = JSON.stringify(await w.store.read());
    assert.throws(() => parseBackup(text), /number/i);
    await assert.rejects(w.book.restore(text, { confirmed: true }), /number/i);
    assert.equal(JSON.stringify(await w.store.read()), before, 'journal untouched');
    const draft = sale(w); await save(w.book, draft);
    assert.equal((await w.book.view()).list('sale')[0].latest.data.number, 'INV-0001');
  });
}

test('a canonical, in-range number restores and numbering continues from it', async () => {
  const text = await craftedBackup('INV-0420');
  const target = new BusinessBook(new MemoryBizStore());
  assert.ok((await target.restore(text, { confirmed: true })).added >= 1);
  const view = await target.view();
  assert.equal(view.nextNumber('sale'), 'INV-0421');
});

test('a full series gives a specific recoverable error, consumes nothing, and a new prefix starts a fresh series', async () => {
  const text = await craftedBackup('INV-999999999');
  const target = new BusinessBook(new MemoryBizStore());
  await target.restore(text, { confirmed: true }); // the highest supported number is itself valid
  const w = { book: target, custId: (await target.view()).parties()[0].docId, itemId: (await target.view()).items()[0].docId };
  const before = JSON.stringify((await target.store.read()));
  const pv = await target.preview(sale(w));
  assert.equal(pv.valid, false);
  assert.match(pv.blocking[0], /INV invoice series is full.*new invoice prefix/i);
  await assert.rejects(target.confirm(sale(w), { confirmed: true, digest: 'a'.repeat(64) }), /series is full|reviewed/i);
  const draft = sale(w); const pv2 = await target.preview(draft);
  await assert.rejects(target.confirm(draft, { confirmed: true, digest: pv2.digest }), /INV invoice series is full/i);
  assert.equal(JSON.stringify(await target.store.read()), before, 'no number consumed, nothing written');
  // recover: a new prefix in the business profile
  const profile = target.newDraft('profile', { name: 'Shop', invoicePrefix: 'SHOP' }); await save(target, profile);
  const next = sale(w); await save(target, next);
  assert.deepEqual((await target.view()).list('sale').map(d => d.latest.data.number).sort(), ['INV-999999999', 'SHOP-0001']);
});

test('a book that already holds an absurd number (stored by an earlier build) stays readable and recovers via a new prefix', async () => {
  const text = JSON.parse(await craftedBackup('INV-0001'));
  const e = text.contexts[0].payload.entries.find(x => x.kind === 'sale'); e.data.number = 'INV-99999999999999999999';
  const store = new MemoryBizStore(text.contexts[0].payload.entries);
  const book = new BusinessBook(store);
  const view = await book.view(); // must not throw: nothing is reset or hidden
  assert.equal(view.list('sale').length, 1);
  const w = { book, custId: view.parties()[0].docId, itemId: view.items()[0].docId };
  const pv = await book.preview(sale(w));
  assert.equal(pv.valid, false); assert.match(pv.blocking[0], /invoice series is full.*new invoice prefix/i);
  await save(book, book.newDraft('profile', { name: 'Shop', invoicePrefix: 'NEW' }));
  await save(book, sale(w));
});

test('a batch import numbers rows with the same checked arithmetic and refuses the whole batch when the series is full', async () => {
  const text = await craftedBackup('INV-999999999');
  const target = new BusinessBook(new MemoryBizStore()); await target.restore(text, { confirmed: true });
  const view = await target.view();
  const partyId = view.parties()[0].docId;
  const entry = (id, n) => ({ opId: id, docId: id, kind: 'sale', status: 'active', suffix: '', data: { number: '', date: '2026-11-01', partyId, partyName: 'Asha Stores', lines: [], amountOnly: true, totalPaise: 100 * n, reference: '', note: '', allowNegativeStock: false, source: 'import', origin: 'imp:x' } });
  const batch = { id: 'imp:full', entries: [entry('imp:full:0', 1), entry('imp:full:1', 2)], warnings: [] };
  const pv = await target.previewBatch(batch);
  assert.equal(pv.valid, false); assert.match(pv.blocking[0], /series is full/i);
  const before = (await target.store.read()).length;
  await assert.rejects(target.confirmBatch(batch, { confirmed: true, digest: pv.digest, basis: pv.basis }), /series is full/i);
  assert.equal((await target.store.read()).length, before);
});

test('two rows in one batch near the end of the series fail as a whole instead of overflowing into a 10th digit', async () => {
  const text = await craftedBackup('INV-999999998');
  const target = new BusinessBook(new MemoryBizStore()); await target.restore(text, { confirmed: true });
  const partyId = (await target.view()).parties()[0].docId;
  const e = (id, n) => ({ opId: id, docId: id, kind: 'sale', status: 'active', suffix: '', data: { number: '', date: '2026-11-01', partyId, partyName: 'Asha Stores', lines: [], amountOnly: true, totalPaise: n, reference: '', note: '', allowNegativeStock: false, source: 'import', origin: 'imp:x' } });
  const batch = { id: 'imp:two', entries: [e('imp:two:0', 100), e('imp:two:1', 200)], warnings: [] };
  const pv = await target.previewBatch(batch);
  assert.equal(pv.valid, false);
  const one = { id: 'imp:one', entries: [e('imp:one:0', 100)], warnings: [] };
  const pv1 = await target.previewBatch(one); assert.ok(pv1.valid, JSON.stringify(pv1.blocking));
  assert.equal(pv1.final[0].data.number, 'INV-999999999');
});

test('a sale series may use any valid prefix (even one that looks like another series)', async () => {
  const w = await world();
  await save(w.book, w.book.newDraft('profile', { name: 'S', invoicePrefix: 'PUR' }));
  await save(w.book, sale(w));
  assert.equal((await w.book.view()).list('sale')[0].latest.data.number, 'PUR-0001', 'a sale series may be called PUR');
});
test('a purchase carrying an INV number is rejected on restore', async () => {
  const backup = JSON.parse(await craftedBackup('INV-0001'));
  const e = backup.contexts[0].payload.entries.find(x => x.kind === 'sale'); e.kind = 'purchase';
  assert.throws(() => parseBackup(reseal(backup)), /does not belong to the PUR series/);
});
