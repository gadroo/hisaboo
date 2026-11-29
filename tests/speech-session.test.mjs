import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeechSession, describeProviders, voicesForLanguage } from '../web/speech-session.js';

const provider = (id, over = {}) => ({ id, label: id.toUpperCase(), active: false, configured: false, reason: 'not configured', verification: 'contract-stub', privacy: { disclosure: `goes to ${id}` }, voices: [], ...over });
const status = {
  stt: { active: 'a', providers: [provider('a', { active: true, configured: true }), provider('b')] },
  tts: { active: 'b', providers: [provider('a'), provider('b', { active: true, configured: true, voices: [{ id: 'v1', languages: ['hi-IN'], sample: '/s.wav' }, { id: 'v2', languages: ['en-IN'], sample: null }] })] },
};
const hosted = (st = status) => ({ calls: [], status: async () => st, cancel() { this.calls.push('cancel'); }, speak: async () => true });
class FakeRecorder { constructor() { FakeRecorder.last = this; this.state = 'idle'; } }
const env = { navigator: { mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); } } }, MediaRecorder: Object.assign(class {}, { isTypeSupported: () => true }), fetch: async () => { throw new Error('no network in unit test'); } };

test('providers and voices are derived from the status, independently for stt and tts', () => {
  const stt = describeProviders(status, 'stt');
  const tts = describeProviders(status, 'tts');
  assert.equal(stt.activeId, 'a'); assert.equal(tts.activeId, 'b');
  assert.equal(stt.voices.length, 0); assert.equal(tts.voices.length, 2);
  assert.deepEqual(stt.others.map(item => item.id), ['b']); assert.equal(stt.others[0].configured, false);
  assert.deepEqual(voicesForLanguage(tts.voices, 'hi-IN').map(v => v.id), ['v1']);
  const none = describeProviders({ stt: { active: null, problem: 'STT_PROVIDER is not supported.', providers: [provider('a')] } }, 'stt');
  assert.equal(none.available, false); assert.match(none.reason, /not supported/);
});

test('consent is per provider: a different provider needs a new consent', async () => {
  const session = new SpeechSession({ environment: env, hosted: hosted() });
  await session.init();
  assert.equal(session.needsConsent('hosted'), true);
  session.grantConsent('hosted');
  assert.equal(session.needsConsent('hosted'), false);
  session.status = { ...status, stt: { active: 'b', providers: [provider('a'), provider('b', { active: true, configured: true })] } };
  assert.equal(session.needsConsent('hosted'), true, 'switching vendor never reuses the old consent');
  session.destroy();
});

test('late transcripts and errors from an old context are dropped', async () => {
  const got = []; const errors = [];
  const session = new SpeechSession({ environment: env, hosted: hosted(), onTranscript: t => got.push(t), onError: (c) => errors.push(c) });
  await session.init();
  const old = session.context;
  session.deliver('late words', {}, old);
  assert.deepEqual(got, ['late words']);
  session.setContext();
  session.deliver('after navigation', {}, old);
  session.fail('network', 'late', old);
  assert.deepEqual(got, ['late words']); assert.deepEqual(errors, []);
  session.destroy();
});

test('start refuses without consent, never opens a microphone, and a recorder error is reported once', async () => {
  const errors = [];
  const session = new SpeechSession({ environment: env, hosted: hosted(), onError: c => errors.push(c) });
  await session.init();
  assert.equal(await session.start('hosted'), false);
  assert.deepEqual(errors, ['consent-required']);
  session.grantConsent('hosted');
  await session.start('hosted');
  assert.ok(errors.includes('mic-denied'));
  session.destroy();
});

test('spoken replies are off by default and a stale context cannot speak', async () => {
  const session = new SpeechSession({ environment: env, hosted: hosted() });
  await session.init();
  assert.equal(session.speechMode, 'off');
  assert.equal(await session.speak('hello'), false);
  session.setSpeechMode('browser');
  const ctx = session.context; session.setContext();
  assert.equal(await session.speak('hello', ctx), false);
  session.destroy();
});

test('unconfigured hosted input is shown as unavailable with the server reason', async () => {
  const st = { stt: { active: 'a', providers: [provider('a', { active: true, configured: false, reason: 'No key on this server.' })] }, tts: { providers: [] } };
  const session = new SpeechSession({ environment: env, hosted: hosted(st) });
  await session.init();
  const option = session.inputOptions()[0];
  assert.equal(option.available, false); assert.match(option.reason, /No key/);
  session.destroy();
});
