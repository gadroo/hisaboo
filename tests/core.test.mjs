import test from 'node:test';
import assert from 'node:assert/strict';
import { newDraft, parseRupees, previewDraft, Notebook, MemoryStore, validateJournal, spokenMoney, numberWords } from '../web/core.js';

const draft = (overrides = {}) => newDraft({ employer: 'Ramesh', date: '2026-11-28', days: '3', rate: '700', received: '1000', ...overrides });
const book = () => new Notebook(new MemoryStore(), { now: () => '2026-11-28T16:30:00.000Z' });

test('money uses integer paise, including Devanagari digits', () => {
  assert.equal(parseRupees('700'), 70000);
  assert.equal(parseRupees('१२.३५'), 1235);
  assert.equal(parseRupees('0.01'), 1);
  for (const value of ['', '-1', '1e3', '1,000', '12.345', 'Infinity', 'NaN', '1.2.3', '9999999999999999999999']) assert.throws(() => parseRupees(value));
});

test('a missing payment is not silently treated as zero', () => {
  assert.equal(previewDraft(draft({ received: '' })).valid, false);
  assert.equal(previewDraft(draft({ received: '0' })).valid, true);
  assert.equal(previewDraft(newDraft()).valid, false);
});

test('work, partial payment and half-day rounding are deterministic', () => {
  const normal = previewDraft(draft());
  assert.equal(normal.record.earnedPaise, 210000);
  assert.equal(normal.record.receivedPaise, 100000);
  assert.equal(previewDraft(draft({ days: '0.5', rate: '100.01' })).record.earnedPaise, 5001);
  for (const days of ['0', '-1', '0.3', '1.25', '366', 'x']) assert.equal(previewDraft(draft({ days })).valid, false);
});

test('dates and invalid kinds are rejected before saving', () => {
  assert.equal(previewDraft(draft({ date: '2026-02-30' })).valid, false);
  assert.equal(previewDraft(draft({ date: '2024-02-29' })).valid, true);
  assert.equal(previewDraft(draft({ kind: 'loan' })).valid, false);
});

test('no ledger mutation without explicit confirmation', async () => {
  const notebook = book();
  await assert.rejects(notebook.commit(draft()), /confirm/);
  await assert.rejects(notebook.commit(draft(), { confirmed: 'yes' }), /confirm/);
  await assert.rejects(notebook.commit(draft({ employer: '' }), { confirmed: true }), /label/);
  assert.deepEqual(await notebook.records(), []);
});

test('confirmed operation is idempotent and balance uses saved values', async () => {
  const notebook = book();
  const pending = draft();
  const first = await notebook.commit(pending, { confirmed: true });
  const again = await notebook.commit(pending, { confirmed: true });
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal((await notebook.records()).length, 1);
  const balance = (await notebook.balances())[0];
  assert.equal(balance.earnedPaise, 210000);
  assert.equal(balance.receivedPaise, 100000);
  assert.equal(balance.netPaise, 110000);
  await assert.rejects(notebook.commit({ ...pending, received: '1200' }, { confirmed: true }), /already saved/);
});

test('correction affects only its specific record and preserves the original in history', async () => {
  const notebook = book();
  const { record } = await notebook.commit(draft(), { confirmed: true });
  await notebook.commit(draft({ employer: 'Suresh', received: '0' }), { confirmed: true });
  const editing = notebook.edit(record);
  editing.received = '1200';
  await notebook.commit(editing, { confirmed: true });
  const balances = await notebook.balances();
  assert.equal(balances.find(item => item.employer === 'Ramesh').netPaise, 90000);
  assert.equal(balances.find(item => item.employer === 'Suresh').netPaise, 210000);
  const history = await notebook.history(record.id);
  assert.equal(history.length, 2);
  assert.equal(history[0].data.receivedPaise, 100000);
  assert.equal(history[1].data.receivedPaise, 120000);
  assert.equal((await notebook.records()).length, 2);
});

test('stale correction from another view cannot overwrite a newer revision', async () => {
  const notebook = book();
  const { record } = await notebook.commit(draft(), { confirmed: true });
  const earlier = notebook.edit(record);
  const later = notebook.edit(record);
  await notebook.commit({ ...earlier, received: '1100' }, { confirmed: true });
  await assert.rejects(notebook.commit({ ...later, received: '1200' }, { confirmed: true }), /another tab/);
  assert.equal((await notebook.balances())[0].receivedPaise, 110000);
});

test('a standalone receipt reduces the recorded net and can show advance/extra received', async () => {
  const notebook = book();
  await notebook.commit(draft({ received: '0' }), { confirmed: true });
  await notebook.commit(draft({ kind: 'payment', received: '2200', days: '', rate: '' }), { confirmed: true });
  assert.equal((await notebook.balances())[0].netPaise, -10000);
});

test('case-insensitive employer labels combine but Hindi/Latin identities are not guessed', async () => {
  const notebook = book();
  await notebook.commit(draft(), { confirmed: true });
  await notebook.commit(draft({ employer: 'RAMESH', kind: 'payment', received: '100' }), { confirmed: true });
  await notebook.commit(draft({ employer: 'रमेश', kind: 'payment', received: '100' }), { confirmed: true });
  assert.equal((await notebook.balances()).length, 2);
});

test('storage failure does not change the draft or invent a saved entry', async () => {
  const pending = draft();
  const before = JSON.stringify(pending);
  const store = new MemoryStore();
  store.append = async () => { throw new Error('disk full'); };
  const notebook = new Notebook(store);
  await assert.rejects(notebook.commit(pending, { confirmed: true }), /disk full/);
  assert.equal(JSON.stringify(pending), before);
  assert.deepEqual(await notebook.records(), []);
});

test('corrupt persistence fails closed instead of silently resetting', async () => {
  assert.throws(() => validateJournal([{}]), /invalid|valid|unreadable/);
  const notebook = new Notebook(new MemoryStore([{}]));
  await assert.rejects(notebook.records(), /invalid|valid/);
});

test('CSV is a personal statement, excludes superseded totals, and escapes formula text', async () => {
  const notebook = book();
  const { record } = await notebook.commit(draft({ employer: '=1+1', note: '@private' }), { confirmed: true });
  await notebook.commit({ ...notebook.edit(record), received: '1200' }, { confirmed: true });
  const csv = await notebook.statement();
  assert.match(csv, /PERSONAL RECORD/);
  assert.match(csv, /'=1\+1/);
  assert.match(csv, /'@private/);
  assert.match(csv, /1200\.00/);
  assert.doesNotMatch(csv, /1000\.00/);
  const backup = JSON.parse(await notebook.backup());
  assert.equal(backup.format, 'wage-notebook-v1');
  assert.equal(backup.events.length, 2);
});

test('spoken output uses words rather than rupee symbols and digit strings', () => {
  assert.equal(spokenMoney(210000, 'hi-IN'), 'दो हजार एक सौ रुपये');
  assert.equal(spokenMoney(120035, 'en-IN'), 'one thousand two hundred rupees thirty five paise');
  assert.equal(numberWords(100000, 'hi-IN'), 'एक लाख');
  assert.doesNotMatch(spokenMoney(210000), /[\d₹]/);
});

test('summary totals are derived only from per-employer balances and never net advances against pending', async () => {
  const { summarize } = await import('../web/core.js');
  const total = summarize([
    { employer: 'A', earnedPaise: 210000, receivedPaise: 100000, netPaise: 110000, entries: 1 },
    { employer: 'B', earnedPaise: 100000, receivedPaise: 150000, netPaise: -50000, entries: 2 },
  ]);
  assert.deepEqual(total, { earnedPaise: 310000, receivedPaise: 250000, pendingPaise: 110000, advancePaise: 50000, accounts: 2, entries: 3 });
  assert.deepEqual(summarize([]), { earnedPaise: 0, receivedPaise: 0, pendingPaise: 0, advancePaise: 0, accounts: 0, entries: 0 });
});
