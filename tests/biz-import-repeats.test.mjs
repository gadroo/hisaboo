import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, suggestMapping, buildImportPlan } from '../web/biz/import.js';
import { BusinessBook } from '../web/biz/book.js';
import { MemoryBizStore } from '../web/biz/store.js';

// Review finding 3: repeated identical rows with NO reference are separate transactions, rows that share a reference are
// the same transaction, and retrying one import is always a no-op.
const enc = text => new TextEncoder().encode(text);
let tick = 0;
const fresh = () => { const store = new MemoryBizStore(); return { store, book: new BusinessBook(store, { now: () => new Date(Date.UTC(2026, 10, 29, 9, 0, tick++)).toISOString() }) }; };
const planFor = async (book, target, text, opts = {}) => {
  const file = readFile(enc(text), `${target}.csv`);
  return buildImportPlan({ target, file, mapping: opts.mapping || suggestMapping(target, file.headers), view: await book.view(), ...opts });
};
const confirm = async (book, plan) => { const pv = await book.previewBatch(plan.batch); assert.ok(pv.valid, JSON.stringify(pv.blocking)); return book.confirmBatch(plan.batch, { confirmed: true, digest: pv.digest }); };
const seedParty = async (book, name = 'Asha') => { const d = book.newDraft('party', { name, customer: true }); const pv = await book.preview(d); await book.confirm(d, { confirmed: true, digest: pv.digest }); };
const HEADER = 'date,party,type,amount,reference\n';

test('two same-date, same-party, same-amount rows without a reference both import; retrying is a no-op', async () => {
  const { book } = fresh(); await seedParty(book);
  const csv = `${HEADER}2026-11-01,Asha,sale,500,\n2026-11-01,Asha,sale,500,\n`;
  const plan = await planFor(book, 'ledger', csv);
  assert.deepEqual(plan.counts, { ok: 2, error: 0, duplicate: 0 });
  assert.match(plan.rows[1].messages.join(' '), /no reference.*separate/i, 'the preview says why both are kept');
  const first = await confirm(book, plan);
  assert.equal(first.count, 2);
  const view = await book.view();
  assert.equal(view.list('sale').length, 2);
  assert.deepEqual(view.list('sale').map(d => d.latest.data.number), ['INV-0001', 'INV-0002']);
  // retry the identical import: preview shows nothing to do, and a forced confirm of the old batch changes nothing
  const again = await planFor(book, 'ledger', csv);
  assert.equal(again.counts.ok, 0); assert.equal(again.counts.duplicate, 2); assert.match(again.rows[0].messages.join(' '), /already imported/i);
  const retry = await book.confirmBatch(plan.batch, { confirmed: true, digest: (await book.previewBatch(plan.batch)).digest ?? '0'.repeat(64) }).catch(e => e);
  assert.equal((await book.view()).list('sale').length, 2, 'no extra entries from a retry');
  assert.ok(retry.duplicate === true || retry instanceof Error);
});

test('rows that share a reference are the same transaction: the repeat is skipped and the preview explains why', async () => {
  const { book } = fresh(); await seedParty(book);
  const plan = await planFor(book, 'ledger', `${HEADER}2026-11-01,Asha,sale,500,B-17\n2026-11-01,Asha,sale,500,B-17\n2026-11-01,Asha,sale,500,B-18\n`);
  assert.deepEqual(plan.counts, { ok: 2, error: 0, duplicate: 1 });
  assert.match(plan.rows[1].messages.join(' '), /reference “B-17”.*line 2.*duplicate/i);
  await confirm(book, plan);
  assert.equal((await book.view()).list('sale').length, 2);
});

test('an unreferenced row that resembles a saved entry is kept but flagged, not silently dropped', async () => {
  const { book } = fresh(); await seedParty(book);
  await confirm(book, await planFor(book, 'ledger', `${HEADER}2026-11-01,Asha,sale,500,\n`));
  const plan = await planFor(book, 'ledger', `${HEADER}2026-11-01,Asha,sale,500,\n2026-11-02,Asha,sale,500,\n`);
  assert.equal(plan.counts.ok, 2, 'a different file with a similar row still imports it');
  assert.match(plan.rows[0].messages.join(' '), /already in your book.*no reference.*separate entry/i);
  await confirm(book, plan);
  assert.equal((await book.view()).list('sale').length, 3);
});

test('a referenced row already saved is still treated as a duplicate of the saved entry', async () => {
  const { book } = fresh(); await seedParty(book);
  await confirm(book, await planFor(book, 'ledger', `${HEADER}2026-11-01,Asha,sale,500,B-17\n`));
  const plan = await planFor(book, 'ledger', `${HEADER}2026-11-01,Asha,sale,500,B-17\n2026-11-05,Asha,sale,100,B-19\n`);
  assert.deepEqual(plan.counts, { ok: 1, error: 0, duplicate: 1 });
});

test('batch row identity is stable: the same file imports to the same operation ids on a second book', async () => {
  const csv = `${HEADER}2026-11-01,Asha,sale,500,\n2026-11-01,Asha,sale,500,\n`;
  const a = fresh(); await seedParty(a.book); const b = fresh(); await seedParty(b.book);
  const [pa, pb] = [await planFor(a.book, 'ledger', csv), await planFor(b.book, 'ledger', csv)];
  assert.deepEqual(pa.batch.entries.map(e => e.opId), pb.batch.entries.map(e => e.opId));
  assert.equal(new Set(pa.batch.entries.map(e => e.opId)).size, 2);
});
