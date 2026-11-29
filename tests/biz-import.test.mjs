import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, decodeText, LIMITS } from '../web/biz/csv.js';
import { readFile, suggestMapping, buildImportPlan, parseDateCell, errorReportCsv } from '../web/biz/import.js';
import { BusinessBook } from '../web/biz/book.js';
import { MemoryBizStore } from '../web/biz/store.js';
import { partyStatement, partiesCsv, itemsCsv, summaryCsv, stockCsv } from '../web/biz/statements.js';

const enc = text => new TextEncoder().encode(text);
const fresh = () => { const store = new MemoryBizStore(); return { store, book: new BusinessBook(store) }; };
const apply = async (book, target, text, opts = {}) => {
  const file = readFile(enc(text), `${target}.csv`);
  const mapping = opts.mapping || suggestMapping(target, file.headers);
  const view = await book.view();
  const plan = buildImportPlan({ target, file, mapping, view, ...opts });
  return { plan, file, view };
};
const confirm = async (book, plan) => {
  const pv = await book.previewBatch(plan.batch);
  assert.ok(pv.valid, JSON.stringify(pv.blocking));
  return book.confirmBatch(plan.batch, { confirmed: true, digest: pv.digest });
};

test('csv reader handles quotes, embedded commas/newlines, CRLF, BOM, semicolons and tabs', () => {
  const r = parseCsv('﻿name,note\r\n"Rao, Sons","said ""hi""\nsecond line"\r\nplain,x\r\n'.replace('﻿', ''));
  assert.deepEqual(r.headers, ['name', 'note']);
  assert.deepEqual(r.rows, [['Rao, Sons', 'said "hi"\nsecond line'], ['plain', 'x']]);
  assert.equal(parseCsv('a;b\n1;2').delimiter, ';');
  assert.equal(parseCsv('a\tb\n1\t2').delimiter, '\t');
  assert.deepEqual(parseCsv('a,b\n,\n1,2\n\n').rows, [['', ''], ['1', '2']]);
  assert.equal(decodeText(enc('﻿x,y')).text, 'x,y');
});

test('csv reader rejects malformed or oversized input with explicit errors', () => {
  assert.throws(() => parseCsv('a,b\n"open,1'), /never closed/);
  assert.throws(() => parseCsv(''), /empty/);
  assert.throws(() => parseCsv('a\u0000b'), /binary/);
  assert.throws(() => parseCsv('x'.repeat(LIMITS.maxBytes + 1)), /import limit/);
  assert.throws(() => parseCsv(`a\n${'y'.repeat(1001)}`), /longer than/);
  assert.throws(() => parseCsv(Array.from({ length: 51 }, (_, i) => `c${i}`).join(',')), /columns/);
  assert.throws(() => parseCsv(['h', ...Array.from({ length: 5002 }, (_, i) => String(i))].join('\n')), /more than 5000 rows/);
  assert.throws(() => decodeText(new Uint8Array([0x50, 0x4b, 3, 4, 0])), /Excel/);
  assert.throws(() => decodeText(enc('%PDF-1.7')), /PDF/);
  const latin = decodeText(new Uint8Array([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0xe9]));
  assert.match(latin.warning, /Windows-1252/);
});

test('parties import: mapping, preview with duplicate/error rows, explicit confirm, atomic and idempotent', async () => {
  const { book } = fresh();
  const text = 'Name,Role,Phone\nAsha Stores,customer,98200\n"Mehta, Traders",supplier,\nAsha Stores,customer,111\n,customer,1\nBadRole,vendor,2\nKiran,both,3\n';
  const { plan, file } = await apply(book, 'parties', text);
  assert.deepEqual(plan.counts, { ok: 3, error: 2, duplicate: 1 });
  assert.equal(plan.canConfirm, false, 'invalid rows block unless explicitly skipped');
  assert.match(plan.reason, /2 rows have problems/);
  assert.equal(plan.rows.find(r => r.line === 4).status, 'duplicate');
  assert.match(errorReportCsv(plan), /BadRole|vendor/);
  const { plan: skip } = await apply(book, 'parties', text, { skipInvalid: true });
  assert.equal(skip.canConfirm, true);
  assert.equal(skip.skippedInvalid, 2);
  const result = await confirm(book, skip);
  assert.equal(result.count, 3);
  const view = await book.view();
  assert.equal(view.parties().length, 3);
  assert.equal(view.partiesNamed('mehta, traders')[0].latest.data.roles[0], 'supplier');
  assert.deepEqual(view.partiesNamed('Kiran')[0].latest.data.roles, ['customer', 'supplier']);
  assert.equal(view.partiesNamed('Asha Stores')[0].latest.data.source, 'import');
  // retry of the same confirmed preview is a no-op
  const pv = await book.previewBatch(skip.batch);
  assert.equal(pv.valid, false, 'ids now collide');
  const retry = await book.confirmBatch(skip.batch, { confirmed: true, digest: skip.batch.id.length ? (await book.view()).entries[0].fp : '' });
  assert.equal(retry.duplicate, true);
  assert.equal((await book.view()).parties().length, 3);
  // re-importing the same file now finds every row already saved
  const again = await apply(book, 'parties', text, { skipInvalid: true });
  assert.equal(again.plan.counts.ok, 0);
  assert.equal(again.plan.canConfirm, false);
  assert.match(again.plan.reason, /already in your book/);
});

test('import needs explicit confirmation and the reviewed digest, and a bad batch writes nothing', async () => {
  const { book, store } = fresh();
  const { plan } = await apply(book, 'parties', 'name\nA\nB\n');
  const pv = await book.previewBatch(plan.batch);
  await assert.rejects(book.confirmBatch(plan.batch, { digest: pv.digest }), /explicitly confirm/);
  await assert.rejects(book.confirmBatch(plan.batch, { confirmed: true, digest: '1'.repeat(64) }), /changed after you reviewed/);
  assert.equal(store.entries.length, 0);
  store.faultAfterAdds = 1;
  await assert.rejects(book.confirmBatch(plan.batch, { confirmed: true, digest: pv.digest }), /Injected/);
  assert.equal(store.entries.length, 0, 'no silent partial import');
  store.faultAfterAdds = null;
  assert.equal((await book.confirmBatch(plan.batch, { confirmed: true, digest: pv.digest })).count, 2);
  assert.equal(store.entries.length, 2);
});

test('items import with tracked flag, opening stock, tax and Indian-formatted prices', async () => {
  const { book } = fresh();
  const text = 'Item,Unit,Sale Price,Purchase Price,GST %,HSN,Track Stock,Opening Stock\nRice,kg,"1,200.50",₹1000,5,1006,yes,12.5\nRepair,job,Rs 300,,,,no,\nBad,kg,12.345,,,,yes,\nFlour,kg,40,30,,,maybe,\nTinned,tin,10,,,,yes,-3\n';
  const { plan } = await apply(book, 'items', text, { skipInvalid: true });
  assert.deepEqual(plan.counts, { ok: 2, error: 3, duplicate: 0 });
  await confirm(book, plan);
  const view = await book.view();
  const rice = view.itemsNamed('Rice')[0];
  assert.equal(rice.latest.data.salePaise, 120050);
  assert.equal(rice.latest.data.taxBp, 500);
  assert.equal(rice.latest.data.hsn, '1006');
  assert.equal(view.stock(rice.docId), 12500);
  assert.equal(view.itemsNamed('Repair')[0].latest.data.tracked, false);
  assert.equal(view.movements(rice.docId)[0].type, 'adjust:opening');
});

test('ledger import: explicit date format, party resolution, create-missing, duplicates, no stock or allocation guesses', async () => {
  const { book } = fresh();
  await apply(book, 'parties', 'name,role\nAsha Stores,customer\n').then(({ plan }) => confirm(book, plan));
  const text = 'Date,Party,Type,Amount,Reference\n05/11/2026,Asha Stores,sale,"1,500.00",B-1\n06/11/2026,Asha Stores,receipt,500,\n06/11/2026,Ghost Co,purchase,90,P-7\n31/02/2026,Asha Stores,sale,5,\n07/11/2026,Asha Stores,gift,5,\n05/11/2026,Asha Stores,sale,1500,B-1\n';
  const noFormat = await apply(book, 'ledger', text, { dateFormat: 'iso' });
  assert.ok(noFormat.plan.rows.every(r => r.status === 'error'), 'a dd/mm date is never guessed under iso');
  const strict = await apply(book, 'ledger', text, { dateFormat: 'dmy', skipInvalid: true });
  assert.deepEqual(strict.plan.counts, { ok: 2, error: 3, duplicate: 1 });
  assert.match(strict.plan.rows.find(r => r.line === 4).messages[0], /Ghost Co.*not saved/);
  const withParty = await apply(book, 'ledger', text, { dateFormat: 'dmy', createMissingParties: true, skipInvalid: true });
  assert.deepEqual(withParty.plan.counts, { ok: 3, error: 2, duplicate: 1 });
  assert.match(withParty.plan.batch.warnings[0], /1 missing party/);
  await confirm(book, withParty.plan);
  const view = await book.view();
  const asha = view.partiesNamed('Asha Stores')[0].docId;
  const ghost = view.partiesNamed('Ghost Co')[0];
  assert.deepEqual(ghost.latest.data.roles, ['supplier']);
  assert.equal(view.position(asha).customer.balancePaise, 150000 - 50000);
  assert.equal(view.position(ghost.docId).supplier.balancePaise, 9000);
  assert.equal(view.list('sale').every(d => d.latest.data.amountOnly), true);
  assert.equal(view.list('receipt')[0].latest.data.allocations.length, 0, 'imported receipts are unallocated, nothing guessed');
  const dupes = await apply(book, 'ledger', text, { dateFormat: 'dmy', createMissingParties: true, skipInvalid: true });
  assert.equal(dupes.plan.counts.ok, 0);
  assert.equal(dupes.plan.canConfirm, false);
});

test('ambiguous party names make a ledger row an error instead of guessing', async () => {
  const { book } = fresh();
  const mk = async name => { const d = book.newDraft('party', { name, allowDuplicateName: true }); const pv = await book.preview(d); await book.confirm(d, { confirmed: true, digest: pv.digest }); };
  await mk('Ram'); await mk('RAM');
  const { plan } = await apply(book, 'ledger', 'date,party,type,amount\n2026-11-01,Ram,sale,10\n');
  assert.match(plan.rows[0].messages[0], /matches 2 saved parties/);
});

test('imports keep Hindi and Latin names separate and treat formula-looking text as plain text', async () => {
  const { book } = fresh();
  const { plan } = await apply(book, 'parties', 'name,note\nRam,a\nराम,b\n=HYPERLINK("http://evil"),c\n@cmd,d\n');
  assert.equal(plan.counts.ok, 4);
  assert.ok(plan.rows.filter(r => r.messages.length).length >= 2);
  await confirm(book, plan);
  const csv = partiesCsv(await book.view());
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.ok(csv.includes(`"'@cmd"`));
  assert.equal((await book.view()).partiesNamed('राम').length, 1);
});

test('mapping validation: required columns, duplicate columns, date parsing', () => {
  const file = readFile(enc('a,b\n1,2\n'));
  assert.throws(() => buildImportPlan({ target: 'parties', file, mapping: { name: -1 }, view: { partiesNamed: () => [] } }), /Map a column/);
  assert.throws(() => buildImportPlan({ target: 'parties', file, mapping: { name: 0, phone: 0 }, view: {} }), /only one field/);
  assert.equal(parseDateCell('2026-11-05', 'iso'), '2026-11-05');
  assert.equal(parseDateCell('5/11/2026', 'dmy'), '2026-11-05');
  assert.equal(parseDateCell('11/5/2026', 'mdy'), '2026-11-05');
  assert.equal(parseDateCell('13/13/2026', 'dmy'), null);
  assert.equal(parseDateCell('05/11/2026', 'iso'), null);
});

test('prototype-pollution style column names and cells cannot reach Object.prototype', async () => {
  const { book } = fresh();
  const file = readFile(enc('__proto__,constructor,name\nx,y,Safe Co\n'));
  const mapping = suggestMapping('parties', file.headers);
  const plan = buildImportPlan({ target: 'parties', file, mapping, view: await book.view() });
  assert.equal(plan.counts.ok, 1);
  assert.equal({}.x, undefined);
  await confirm(book, plan);
  assert.equal({}.polluted, undefined);
});

test('statements are formula-safe, directional and distinguish void documents', async () => {
  const { book } = fresh();
  const party = book.newDraft('party', { name: '=cmd|calc', customer: true, supplier: true });
  const save = async d => { const pv = await book.preview(d); assert.ok(pv.valid, JSON.stringify(pv.errors)); return book.confirm(d, { confirmed: true, digest: pv.digest }); };
  await save(party);
  const s1 = book.newDraft('sale', { partyId: party.id, date: '2026-11-01', amount: '100', paidNow: '30', note: '+SUM(A1)' });
  await save(s1);
  const s2 = book.newDraft('sale', { partyId: party.id, date: '2026-11-02', amount: '50', paidNow: '0' });
  await save(s2);
  const v = await book.view();
  await save(book.newDraft('void', { targetId: s2.id, baseRevision: v.get(s2.id).latest.revision, reason: 'dup' }));
  const view = await book.view();
  const csv = partyStatement(view, party.id, 'customer');
  assert.ok(csv.startsWith('﻿"PERSONAL BOOKKEEPING RECORD'));
  assert.ok(csv.includes(`"'=cmd|calc"`), 'party name neutralised');
  assert.ok(csv.includes(`"'+SUM(A1)"`));
  assert.ok(csv.includes('customer owes you'));
  assert.ok(csv.includes('VOID (no effect)'));
  assert.ok(csv.includes('"70.00"'), 'balance 100 - 30 received');
  const supplierCsv = partyStatement(view, party.id, 'supplier');
  assert.ok(supplierCsv.includes('"settled"'));
  assert.ok(summaryCsv(view).includes('never netted'));
  assert.ok(itemsCsv(view).includes('track stock'));
  assert.ok(stockCsv(view).includes('Stock on hand'));
});

test('exported parties and items re-import cleanly (round trip through the real parser)', async () => {
  const a = fresh();
  await apply(a.book, 'parties', 'name,role,phone,note\n"Rao, Sons",both,"+91 98200 00000","said ""ok"""\n').then(({ plan }) => confirm(a.book, plan));
  await apply(a.book, 'items', 'name,unit,sale price,track stock,opening stock\nRice,kg,40,yes,5\n').then(({ plan }) => confirm(a.book, plan));
  const view = await a.book.view();
  const b = fresh();
  const parties = await apply(b.book, 'parties', partiesCsv(view).replace(/^﻿/, ''));
  assert.equal(parties.plan.counts.ok, 1);
  await confirm(b.book, parties.plan);
  assert.equal((await b.book.view()).parties()[0].latest.data.name, 'Rao, Sons');
  assert.equal((await b.book.view()).parties()[0].latest.data.note, 'said "ok"');
  const items = await apply(b.book, 'items', itemsCsv(view).replace(/^﻿/, ''));
  assert.equal(items.plan.counts.ok, 1, JSON.stringify(items.plan.rows));
});
