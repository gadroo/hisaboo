import test from 'node:test';
import assert from 'node:assert/strict';
import { interpret, normalizeNumbers, parseNumberPhrase } from '../web/parser.js';
import { newDraft, previewDraft } from '../web/core.js';

const examples = [
  ['Ramesh ke yahan teen din kaam kiya, saat sau roz. Aaj ek hazaar mile.', 'Ramesh'],
  ['रमेश के यहाँ तीन दिन काम किया, सात सौ रोज। आज एक हजार मिले।', 'रमेश'],
  ['Worked 3 days for Ramesh at 700 per day. Received 1000.', 'Ramesh'],
  ['Worked three days for Ramesh at seven hundred per day. Received one thousand.', 'Ramesh'],
];
for (const [text, employer] of examples) {
  test(`work account: ${text}`, () => {
    const result = interpret(text);
    assert.equal(result.intent, 'entry');
    assert.equal(result.patch.employer, employer);
    assert.equal(result.patch.days, '3');
    assert.equal(result.patch.rate, '700');
    assert.equal(result.patch.received, '1000');
    assert.equal(result.patch.kind, 'work');
    assert.equal(previewDraft(newDraft(result.patch)).valid, true);
  });
}

test('Hindi and English numbers are normalized, including Devanagari digits', () => {
  assert.equal(normalizeNumbers('बारह सौ'), '1200');
  assert.equal(normalizeNumbers('twelve hundred'), '1200');
  assert.equal(normalizeNumbers('एक हजार दो सौ'), '1200');
  assert.equal(normalizeNumbers('₹१,२००'), '₹1200');
  assert.equal(normalizeNumbers('twenty one days'), '21 days');
  assert.equal(parseNumberPhrase('one two'), null);
});

test('standalone payment is a receipt, not invented work', () => {
  const result = interpret('Ramesh paid me 1200 today.');
  assert.equal(result.patch.employer, 'Ramesh');
  assert.equal(result.patch.kind, 'payment');
  assert.equal(result.patch.received, '1200');
  assert.equal(result.patch.days, undefined);
  assert.equal(result.patch.rate, undefined);
});

test('a missing receipt remains unknown unless no payment is explicitly stated', () => {
  assert.equal(interpret('Ramesh ke yahan 3 din, 700 roz.').patch.received, undefined);
  assert.equal(interpret('Ramesh ke yahan 3 din, 700 roz, kuch nahi mile.').patch.received, '0');
});

test('a correction extracts the replacement rather than the negated amount', () => {
  const result = interpret('Nahi, 1000 nahi, 1200 mile the.');
  assert.equal(result.intent, 'correction');
  assert.equal(result.patch.received, '1200');
  assert.equal(result.patch.kind, undefined);
});

test('yes with a correction is not a confirmation', () => {
  const result = interpret('Haan, 1000 nahi, 1200 mile the.');
  assert.equal(result.intent, 'correction');
  assert.equal(result.patch.received, '1200');
});

test('a follow-up payment amount does not change an existing work draft into payment-only', () => {
  const pending = newDraft({ employer: 'Ramesh', days: '3', rate: '700' });
  const result = interpret('1200 mile', { draft: pending });
  assert.notEqual(result.patch.kind, 'payment');
  assert.equal(result.patch.received, '1200');
});

test('balance question uses the explicitly named employer, without mutating an entry', () => {
  const result = interpret('Ramesh se kitna lena baaki hai?', { employers: ['Ramesh', 'Suresh'] });
  assert.equal(result.intent, 'balance');
  assert.equal(result.employer, 'Ramesh');
  assert.deepEqual(result.patch, {});
});

test('known Hindi employer remains its own label, not a guessed transliteration', () => {
  assert.equal(interpret('रमेश से कितना लेना बाकी है?', { employers: ['Ramesh', 'रमेश'] }).employer, 'रमेश');
});

test('two employer names are not silently combined', () => {
  const result = interpret('Ramesh and Suresh ke yahan 3 din, 700 roz.', { employers: ['Ramesh', 'Suresh'] });
  assert.equal(result.patch.employer, undefined);
  assert.ok(result.warnings.some(message => message.includes('employer')));
});

test('uncertain amounts and foreign/negative currency require manual review', () => {
  for (const text of ['Ramesh ke yahan lagbhag 3 din, 700 roz, 1000 mile.', 'Ramesh paid me -1000.', 'Ramesh paid me $1000.']) {
    const result = interpret(text);
    assert.equal(result.patch.received, undefined);
    assert.ok(result.warnings.length);
  }
});

test('multiple different rates or payments are not reduced to a guessed total', () => {
  const result = interpret('Worked 3 days for Ramesh at 700 per day. Received 1000. Received 500.');
  assert.equal(result.patch.received, undefined);
  assert.ok(result.warnings.length);
});

test('a number fills only one unambiguous missing numeric field', () => {
  const result = interpret('1200', { draft: newDraft({ employer: 'Ramesh', days: '3', rate: '700' }) });
  assert.equal(result.patch.received, '1200');
  const ambiguous = interpret('1200', { draft: newDraft({ employer: 'Ramesh' }) });
  assert.equal(ambiguous.patch.received, undefined);
  assert.ok(ambiguous.warnings.length);
});

test('ranges and chained payments cannot be mistaken for a single exact amount', () => {
  for (const text of ['Ramesh ke yahan 2-3 din, 700 roz, 1000 mile.', 'Ramesh paid me 1000 and 500.']) {
    const result = interpret(text);
    assert.equal(result.patch.received, undefined);
    assert.equal(result.patch.days, undefined);
    assert.ok(result.warnings.length);
  }
});

test('literal confirmation is distinct from silence, uncertainty and cancellation', () => {
  assert.equal(interpret('हाँ').intent, 'confirm');
  assert.equal(interpret('haan ji').intent, 'confirm');
  assert.equal(interpret('yes save it').intent, 'confirm');
  assert.notEqual(interpret('hmm').intent, 'confirm');
  assert.notEqual(interpret('shayad haan').intent, 'confirm');
  assert.equal(interpret('nahi').intent, 'cancel');
  assert.equal(interpret('').intent, 'unknown');
});

test('discard, repeated-confirm and saved-entry targeting are explicit intents, never guesses', () => {
  assert.equal(interpret('discard draft').intent, 'discard');
  assert.equal(interpret('फिर से शुरू करो').intent, 'discard');
  assert.equal(interpret('haan kar do').intent, 'confirm');
  assert.equal(interpret('rehne do').intent, 'cancel');
  assert.equal(interpret('Ramesh ki entry sudhaaro', { employers: ['Ramesh', 'Suresh'] }).employer, 'Ramesh');
  assert.equal(interpret('Ramesh ki entry sudhaaro', { employers: ['Ramesh', 'Suresh'] }).intent, 'target');
  assert.equal(interpret('edit the entry', { employers: ['Ramesh'] }).employer, '');
  assert.equal(interpret('Mohan ki entry sudhaaro', { employers: ['Ramesh'] }).employer, '', 'unknown names are not invented');
});

test('"not sure" and "don\'t remember" amounts are refused as estimates', () => {
  for (const text of ['Ramesh ke yahan 3 din kaam kiya, rate pata nahi, shayad 700', 'worked 3 days, not sure about 700', 'roughly 700 roz, 3 din']) {
    const result = interpret(text);
    assert.equal(result.patch.rate, undefined, text);
    assert.ok(result.warnings.length, text);
  }
});
