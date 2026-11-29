import test from 'node:test';
import assert from 'node:assert/strict';
import { BusinessBook } from '../web/biz/book.js';
import { MemoryBizStore } from '../web/biz/store.js';
import { VoiceFlow } from '../web/biz/voice-flow.js';
import { interpretBusiness } from '../web/biz/intent.js';

let tick = 0;
const save = async (book, draft) => { const pv = await book.preview(draft); assert.ok(pv.valid, JSON.stringify([pv.errors, pv.blocking])); return book.confirm(draft, { confirmed: true, digest: pv.digest }); };
async function setup(language = 'en-IN') {
  const book = new BusinessBook(new MemoryBizStore(), { now: () => new Date(Date.UTC(2026, 10, 29, 10, 0, tick++)).toISOString() });
  const ids = {};
  for (const [key, name, customer, supplier] of [['ramesh', 'Ramesh', true, false], ['sharma', 'Sharma', false, true], ['both', 'Gupta', true, true]]) { const d = book.newDraft('party', { name, customer, supplier }); await save(book, d); ids[key] = d.id; }
  const item = book.newDraft('item', { name: 'rice', unit: 'kg', tracked: true, openingQty: '20' }); await save(book, item); ids.rice = item.id;
  let view = await book.view();
  const flow = new VoiceFlow({ view: () => view, newDraft: (k, o) => book.newDraft(k, o), language });
  return { book, ids, flow, refresh: async () => { view = await book.view(); return view; } };
}

test('sale by voice: one question at a time, nothing saved until a displayed digest is confirmed', async () => {
  const { book, flow, ids, refresh } = await setup();
  let r = flow.handle('sold 5 kg rice to Ramesh');
  assert.equal(r.ask, 'rate'); assert.match(r.reply, /price/i);
  assert.equal((await book.view()).list('sale').length, 0, 'asking a question saves nothing');
  r = flow.handle('60');
  assert.equal(r.ask, 'paidNow'); // never guessed as zero
  r = flow.handle('200');
  assert.equal(r.action, 'review'); assert.equal(r.draft.paidNow, '200');
  r = flow.handle('yes');
  assert.equal(r.action, 'review', 'a yes before the details were displayed is not a save');
  const pv = await book.preview(flow.draft); assert.ok(pv.valid);
  flow.setReviewed(pv.digest);
  r = flow.handle('yes');
  assert.equal(r.action, 'confirm'); assert.equal(r.digest, pv.digest);
  await book.confirm(flow.draft, { confirmed: true, digest: r.digest });
  const view = await refresh();
  assert.equal(view.stock(ids.rice), 15000); assert.equal(view.position(ids.ramesh).customer.balancePaise, 10000);
});

test('a spoken correction withdraws the review; the old digest cannot be reused by "yes"', async () => {
  const { flow, book } = await setup();
  flow.handle('sold 5 kg rice to Ramesh at 60 per kg, received 200');
  const pv = await book.preview(flow.draft); flow.setReviewed(pv.digest);
  let r = flow.handle('actually 7 kg');
  assert.equal(r.action, 'review'); assert.equal(flow.draft.lines[0].qty, '7');
  r = flow.handle('yes');
  assert.equal(r.action, 'review');
  assert.equal(flow.reviewedDigest, null);
});

test('Hindi/Hinglish purchase and payment statements', async () => {
  const { flow, ids } = await setup('hi-IN');
  let r = flow.handle('Sharma से 10 kg rice खरीदा 40 रुपये kilo');
  assert.equal(flow.draft.kind, 'purchase'); assert.equal(flow.draft.partyId, ids.sharma); assert.equal(flow.draft.lines[0].rate, '40');
  assert.equal(r.ask, 'paidNow'); assert.match(r.reply, /कितने/);
  r = flow.handle('कुछ नहीं दिया'); assert.equal(flow.draft.paidNow, '0'); assert.equal(r.action, 'review');
  flow.reset();
  r = flow.handle('Sharma ko paanch sau diye');
  assert.equal(flow.draft.kind, 'payment'); assert.equal(flow.draft.amount, '500'); assert.equal(r.action, 'review');
});

test('unsupported or uncertain input produces no guessed financial fact', async () => {
  const { flow } = await setup();
  for (const text of ['sold about 5 kg rice to Ramesh', 'Ramesh se 500 ya 600 mile', 'received $50 from Ramesh', 'sold rice and bought rice', 'bought 5 kg rice from Ramesh and Sharma', 'hello there']) {
    const r = flow.handle(text);
    assert.equal(flow.draft, null, text); assert.equal(r.action, null, text);
  }
  assert.equal(interpretBusiness('sold 2 kg rice to Ramesh at 60 or 70').intent, 'unknown');
});

test('unknown party is never invented; a bare number needs a pending question', async () => {
  const { flow } = await setup();
  let r = flow.handle('received 500 from Nobody');
  assert.equal(r.ask, 'party'); assert.equal(flow.draft.partyId, '');
  r = flow.handle('Nobody again'); assert.equal(flow.draft.partyId, ''); assert.match(r.reply, /party|list/i);
  flow.reset();
  r = flow.handle('300'); assert.equal(flow.draft, null);
});

test('balance question keeps customer and supplier sides apart', async () => {
  const { flow, book, ids, refresh } = await setup();
  const sale = book.newDraft('sale', { partyId: ids.both, lines: [{ itemId: ids.rice, name: 'rice', unit: 'kg', qty: '2', rate: '100', discount: '', tax: '', hsn: '' }], paidNow: '0' }); await save(book, sale);
  const buy = book.newDraft('purchase', { partyId: ids.both, lines: [{ itemId: ids.rice, name: 'rice', unit: 'kg', qty: '3', rate: '50', discount: '', tax: '', hsn: '' }], paidNow: '0' }); await save(book, buy);
  await refresh();
  const r = flow.handle('Gupta ka kitna baaki hai');
  assert.equal(r.action, 'balance');
  assert.match(r.reply, /owes you/); assert.match(r.reply, /You owe/); assert.match(r.reply, /₹200/); assert.match(r.reply, /₹150/);
  assert.equal(flow.draft, null, 'a question does not create a draft');
});

test('cancel and discard clear the draft; mixing kinds is refused', async () => {
  const { flow } = await setup();
  flow.handle('sold 5 kg rice to Ramesh');
  let r = flow.handle('bought 5 kg rice from Sharma');
  assert.match(r.reply, /discard|Finish/); assert.equal(flow.draft.kind, 'sale');
  r = flow.handle('cancel'); assert.equal(r.action, 'discard'); assert.equal(flow.draft, null);
});
