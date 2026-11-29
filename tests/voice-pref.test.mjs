import test from 'node:test';
import assert from 'node:assert/strict';
import { loadVoicePref, saveVoicePref, VOICE_PREF_BASE } from '../web/voice-pref.js';

const memory = (seed = {}) => { const data = new Map(Object.entries(seed)); return { data, getItem: k => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: k => data.delete(k) }; };
const sarvamVoices = [{ id: 'bulbul:v3/priya' }, { id: 'bulbul:v3/shubh' }];
const openaiVoices = [{ id: 'alloy' }, { id: 'nova' }];

test('a phase-1 legacy voice migrates to the Sarvam-scoped key once, and the legacy key is retired', () => {
  const storage = memory({ [VOICE_PREF_BASE]: 'bulbul:v3/priya' });
  assert.equal(loadVoicePref(storage, 'sarvam', sarvamVoices), 'bulbul:v3/priya');
  assert.equal(storage.getItem(`${VOICE_PREF_BASE}:sarvam`), 'bulbul:v3/priya');
  assert.equal(storage.getItem(VOICE_PREF_BASE), null);
  assert.equal(loadVoicePref(storage, 'sarvam', sarvamVoices), 'bulbul:v3/priya', 'stable on the second load');
});

test('the legacy Sarvam voice is never assigned to another provider, and is kept for Sarvam', () => {
  const storage = memory({ [VOICE_PREF_BASE]: 'bulbul:v3/priya' });
  assert.equal(loadVoicePref(storage, 'openai', openaiVoices), '');
  assert.equal(loadVoicePref(storage, 'openai', [...openaiVoices, { id: 'bulbul:v3/priya' }]), '', 'even if an id happened to match');
  assert.equal(storage.getItem(`${VOICE_PREF_BASE}:openai`), null);
  assert.equal(storage.getItem(VOICE_PREF_BASE), 'bulbul:v3/priya', 'left in place until Sarvam is active');
  assert.equal(loadVoicePref(storage, 'sarvam', sarvamVoices), 'bulbul:v3/priya');
});

test('a legacy value Sarvam does not offer is not migrated; an existing scoped choice is not overwritten', () => {
  const stale = memory({ [VOICE_PREF_BASE]: 'gone-voice' });
  assert.equal(loadVoicePref(stale, 'sarvam', sarvamVoices), '');
  assert.equal(stale.getItem(`${VOICE_PREF_BASE}:sarvam`), null);
  const both = memory({ [VOICE_PREF_BASE]: 'bulbul:v3/priya', [`${VOICE_PREF_BASE}:sarvam`]: 'bulbul:v3/shubh' });
  assert.equal(loadVoicePref(both, 'sarvam', sarvamVoices), 'bulbul:v3/shubh');
  assert.equal(both.getItem(VOICE_PREF_BASE), null);
});

test('choices are stored per provider and a stored id the provider does not offer is ignored', () => {
  const storage = memory();
  assert.equal(saveVoicePref(storage, 'openai', 'nova'), true);
  assert.equal(saveVoicePref(storage, 'sarvam', 'bulbul:v3/priya'), true);
  assert.equal(loadVoicePref(storage, 'openai', openaiVoices), 'nova');
  assert.equal(loadVoicePref(storage, 'sarvam', sarvamVoices), 'bulbul:v3/priya');
  assert.equal(loadVoicePref(storage, 'openai', [{ id: 'alloy' }]), '');
  assert.equal(loadVoicePref(storage, '', openaiVoices), '', 'no provider, no preference');
  assert.equal(saveVoicePref(storage, '', 'x'), false);
});

test('unavailable storage never throws', () => {
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  assert.equal(loadVoicePref(broken, 'sarvam', sarvamVoices), '');
  assert.equal(saveVoicePref(broken, 'sarvam', 'bulbul:v3/priya'), false);
});
