import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, suggestMapping, buildImportPlan } from '../web/biz/import.js';
import { BusinessBook } from '../web/biz/book.js';
import { MemoryBizStore } from '../web/biz/store.js';

// Review finding 5: confirming an import must be judged against the book as it is INSIDE the transaction, not against the
// book the preview happened to see. Two BusinessBook objects over one store stand in for two browser tabs.
const enc = text => new TextEncoder().encode(text);
let tick = 0;
const clock = () => new Date(Date.UTC(2026, 10, 29, 9, 0, tick++)).toISOString();
const tabs = () => { const store = new MemoryBizStore(); return { store, a: new BusinessBook(store, { now: clock }), b: new BusinessBook(store, { now: clock }) }; };
const plan = async (book, target, text, opts = {}) => { const file = readFile(enc(text), `${target}.csv`); return buildImportPlan({ target, file, mapping: suggestMapping(target, file.headers), view: await book.view(), ...opts }); };
const save = async (book, draft) => { const pv = await book.preview(draft); assert.ok(pv.valid, JSON.stringify([pv.errors, pv.blocking])); return book.confirm(draft, { confirmed: true, digest: pv.digest }); };
const names = async book => (await book.view()).parties().map(p => p.latest.data.name);

test('a stale tab cannot import a party that another tab has since created', async () => {
  const { store, a, b } = tabs();
  const p = await plan(a, 'parties', 'name,role\nRao Traders,customer\n');
  const pv = await a.previewBatch(p.batch); assert.ok(pv.valid);
  await save(b, b.newDraft('party', { name: 'Rao Traders', customer: true })); // tab B gets there first
  await assert.rejects(a.confirmBatch(p.batch, { confirmed: true, digest: pv.digest }), /changed since|review again/i);
  assert.deepEqual(await names(a), ['Rao Traders'], 'no duplicate party was created');
});

test('a stale tab cannot import an item name that now exists', async () => {
  const { a, b } = tabs();
  const p = await plan(a, 'items', 'name,unit,opening stock\nRice,kg,10\n');
  const pv = await a.previewBatch(p.batch);
  await save(b, b.newDraft('item', { name: 'Rice', unit: 'kg', tracked: true, openingQty: '5' }));
  await assert.rejects(a.confirmBatch(p.batch, { confirmed: true, digest: pv.digest }), /changed since|review again/i);
  assert.equal((await a.view()).items().length, 1);
});

test('ledger rows that planned a new party are re-planned when another tab created that party', async () => {
  const { a, b } = tabs();
  const p = await plan(a, 'ledger', 'date,party,type,amount,reference\n2026-11-01,Gupta,sale,300,R1\n', { createMissingParties: true });
  assert.equal(p.counts.ok, 1);
  const pv = await a.previewBatch(p.batch);
  await save(b, b.newDraft('party', { name: 'Gupta', customer: true }));
  await assert.rejects(a.confirmBatch(p.batch, { confirmed: true, digest: pv.digest }), /changed since|review again/i);
  assert.equal((await names(a)).filter(n => n === 'Gupta').length, 1);
  // a fresh preview in the stale tab now plans against the new state and imports cleanly
  const fresh = await plan(a, 'ledger', 'date,party,type,amount,reference\n2026-11-01,Gupta,sale,300,R1\n', { createMissingParties: true });
  const pv2 = await a.previewBatch(fresh.batch);
  await a.confirmBatch(fresh.batch, { confirmed: true, digest: pv2.digest });
  assert.equal((await a.view()).list('sale').length, 1);
  assert.equal((await names(a)).filter(n => n === 'Gupta').length, 1);
});

test('an unrelated change in another tab does not stop a still-valid import', async () => {
  const { a, b } = tabs();
  await save(a, a.newDraft('party', { name: 'Asha', customer: true }));
  const p = await plan(a, 'ledger', 'date,party,type,amount,reference\n2026-11-01,Asha,sale,300,R1\n');
  const pv = await a.previewBatch(p.batch);
  await save(b, b.newDraft('item', { name: 'Soap', unit: 'pcs', tracked: false }));
  const out = await a.confirmBatch(p.batch, { confirmed: true, digest: pv.digest });
  assert.equal(out.duplicate, false); assert.equal(out.count, 1);
});

test('retrying a committed identical batch returns the existing result even though the first commit changed the state', async () => {
  const { a, b } = tabs();
  const p = await plan(a, 'parties', 'name,role\nRao,customer\nSen,supplier\n');
  const pv = await a.previewBatch(p.batch);
  const first = await a.confirmBatch(p.batch, { confirmed: true, digest: pv.digest });
  assert.deepEqual([first.duplicate, first.count], [false, 2]);
  const retry = await b.confirmBatch(p.batch, { confirmed: true, digest: pv.digest }); // e.g. the other tab / a double click
  assert.deepEqual([retry.duplicate, retry.count], [true, 2]);
  assert.equal((await names(a)).length, 2);
});

test('the same batch id with changed contents is rejected, even when the old digest is presented', async () => {
  const { a } = tabs();
  await save(a, a.newDraft('party', { name: 'Asha', customer: true }));
  const csv = n => `date,party,type,amount,reference\n2026-11-01,Asha,sale,${n},R1\n`;
  const p = await plan(a, 'ledger', csv(300));
  const pv = await a.previewBatch(p.batch);
  await a.confirmBatch(p.batch, { confirmed: true, digest: pv.digest });
  const forged = { ...p.batch, entries: p.batch.entries.map(e => ({ ...e, data: { ...e.data, totalPaise: 999900 } })) };
  await assert.rejects(a.confirmBatch(forged, { confirmed: true, digest: pv.digest }), /different contents|changed after you reviewed/i);
  const sales = (await a.view()).list('sale');
  assert.equal(sales.length, 1); assert.equal(sales[0].latest.data.totalPaise, 30000);
});

test('a batch that was never previewed against any state is refused', async () => {
  const { a } = tabs();
  const manual = { id: 'imp:manual', entries: [{ opId: 'imp:manual:0', docId: 'imp:manual:0', kind: 'party', status: 'active', suffix: '', data: { name: 'Zed', roles: ['customer'], phone: '', address: '', taxId: '', note: '', source: 'import', origin: 'x' } }], warnings: [] };
  const pv = await a.previewBatch(manual);
  await assert.rejects(a.confirmBatch(manual, { confirmed: true, digest: pv.digest }), /preview/i);
  const ok = await a.confirmBatch(manual, { confirmed: true, digest: pv.digest, basis: pv.basis });
  assert.equal(ok.count, 1);
});

test('a hand-built batch is bound to the state it was previewed against', async () => {
  const { a, b } = tabs();
  const manual = { id: 'imp:manual2', entries: [{ opId: 'imp:manual2:0', docId: 'imp:manual2:0', kind: 'party', status: 'active', suffix: '', data: { name: 'Zed', roles: ['customer'], phone: '', address: '', taxId: '', note: '', source: 'import', origin: 'x' } }], warnings: [] };
  const pv = await a.previewBatch(manual);
  await save(b, b.newDraft('party', { name: 'Zed', customer: true }));
  await assert.rejects(a.confirmBatch(manual, { confirmed: true, digest: pv.digest, basis: pv.basis }), /changed since|review again/i);
});
