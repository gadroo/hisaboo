import test from 'node:test';
import assert from 'node:assert/strict';
import { HostedRecorder } from '../web/recorder.js';
import { HostedVoice } from '../web/voice-client.js';
import { SpeechSession } from '../web/speech-session.js';

// Simulated microphone/MediaRecorder/fetch: this proves which provider id each request names and what the page does
// on a 409. The browser-to-server version of the same flow is tests/browser/provider-binding.mjs.
const prov = (id, over = {}) => ({ id, label: id.toUpperCase(), active: false, configured: true, reason: null, verification: 'x', privacy: { disclosure: `goes to ${id}` }, voices: [], languages: ['hi-IN'], ...over });
const statusFor = (stt, tts) => ({
  stt: { active: stt, providers: ['sarvam', 'openai'].map(id => prov(id, { active: id === stt })) },
  tts: { active: tts, providers: ['sarvam', 'openai'].map(id => prov(id, { active: id === tts, voices: [{ id: `${id}/v`, languages: ['hi-IN'], sample: null }] })) },
  candidates: [], configured: true,
});
function world({ transcribe }) {
  const tracks = []; const recorders = []; const calls = [];
  class FakeRecorder {
    static isTypeSupported() { return true; }
    constructor(stream, options) { this.options = options; this.state = 'inactive'; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { if (this.state === 'inactive') return; this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
    emit() { this.ondataavailable?.({ data: new Blob([new Uint8Array(4000)], { type: 'audio/webm' }) }); }
  }
  const env = {
    MediaRecorder: FakeRecorder,
    navigator: { mediaDevices: { getUserMedia: async () => { const track = { stop() {} }; tracks.push(track); return { getTracks: () => [track] }; } } },
    fetch: async (url, init) => { calls.push({ url, init }); return transcribe(url, init); },
  };
  return { env, recorders, calls };
}
const json = (status, body) => new Response(JSON.stringify(body), { status });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the recorder names the provider it was started for, and a recording without one is refused', async () => {
  const w = world({ transcribe: async () => json(200, { transcript: 'ok' }) });
  const errors = [];
  const recorder = new HostedRecorder({ environment: w.env, onError: code => errors.push(code) });
  assert.equal(await recorder.start({}), false);
  assert.deepEqual(errors, ['unavailable']);
  assert.equal(w.calls.length, 0);
  assert.equal(await recorder.start({ provider: 'sarvam' }), true);
  w.recorders[0].emit(); await wait(650); recorder.stop(); await wait(10);
  assert.equal(new URL(w.calls[0].url, 'http://x').searchParams.get('provider'), 'sarvam');
});

test('STT provider is captured when the recording starts, not read again after the status is refreshed', async () => {
  const w = world({ transcribe: async () => json(200, { transcript: 'ok' }) });
  const session = new SpeechSession({ environment: w.env, hosted: { status: async () => statusFor('sarvam', 'sarvam'), cancel() {}, speak: async () => true } });
  await session.init();
  session.grantConsent('hosted');
  assert.equal(await session.start('hosted'), true);
  session.status = statusFor('openai', 'openai'); // a refresh lands while the person is still speaking
  w.recorders[0].emit(); await wait(650); session.stop(); await wait(10);
  assert.equal(new URL(w.calls[0].url, 'http://x').searchParams.get('provider'), 'sarvam', 'must name the provider that was consented to');
  session.destroy();
});

test('409 provider_not_active: no retry, status refreshed, consent withdrawn, person told', async () => {
  let current = statusFor('sarvam', 'sarvam');
  const w = world({ transcribe: async () => json(409, { error: { code: 'provider_not_active', message: 'This server uses a different speech provider now. Reload the page; nothing was sent.' } }) });
  const errors = []; const transcripts = [];
  let statusCalls = 0;
  const session = new SpeechSession({ environment: w.env, onTranscript: t => transcripts.push(t), onError: (code, message) => errors.push(code), hosted: { status: async () => { statusCalls += 1; return current; }, cancel() {}, speak: async () => true } });
  await session.init();
  session.grantConsent('hosted');
  await session.start('hosted');
  current = statusFor('openai', 'sarvam'); // the server was switched
  w.recorders[0].emit(); await wait(650); session.stop(); await wait(30);
  assert.equal(w.calls.length, 1, 'no automatic retry or second destination');
  assert.equal(statusCalls, 2, 'capabilities refreshed');
  assert.equal(session.stt.activeId, 'openai');
  assert.equal(session.needsConsent('hosted'), true, 'the old consent does not carry over');
  assert.deepEqual(transcripts, []);
  assert.ok(errors.includes('provider-changed'), errors.join());
  // sending again requires a fresh tick, and then names the NEW provider
  assert.equal(await session.start('hosted'), false);
  session.grantConsent('hosted');
  assert.equal(await session.start('hosted'), true);
  w.recorders[1].emit(); await wait(650); session.stop(); await wait(30);
  assert.equal(new URL(w.calls[1].url, 'http://x').searchParams.get('provider'), 'openai');
  session.destroy();
});

test('TTS requests carry the selected provider id; a 409 is not retried', async () => {
  const bodies = [];
  const client = new HostedVoice({
    fetchImpl: async (url, init) => { bodies.push(JSON.parse(init.body)); return json(409, { error: { code: 'provider_not_active', message: 'different provider' } }); },
    AudioImpl: class {}, urlApi: {},
  });
  await assert.rejects(client.speak('namaste', { voice: 'sarvam/v', language: 'hi-IN', provider: 'sarvam' }), error => error.code === 'provider_not_active');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].provider, 'sarvam');
  await assert.rejects(client.speak('x', { voice: 'v', language: 'hi-IN' }), error => error.code === 'unavailable', 'a reply without a provider id is refused locally');
  assert.equal(bodies.length, 1);
});

test('session speech: reply provider is the one the voice was chosen for; a 409 turns replies off and refreshes', async () => {
  let current = statusFor('sarvam', 'sarvam');
  const bodies = [];
  const hosted = new HostedVoice({ fetchImpl: async (url, init) => { if (url.includes('status')) return json(200, current); bodies.push(JSON.parse(init.body)); return json(409, { error: { code: 'provider_not_active', message: 'different provider' } }); }, AudioImpl: class {}, urlApi: {} });
  const errors = [];
  const w = world({ transcribe: async () => json(200, {}) });
  const session = new SpeechSession({ environment: { ...w.env, speechSynthesis: undefined }, hosted, onError: code => errors.push(code) });
  await session.init();
  session.setSpeechMode('hosted', 'sarvam/v', 'sarvam');
  current = statusFor('sarvam', 'openai');
  assert.equal(await session.speak('Ramesh ko 500'), false);
  await wait(20); // the refresh of capabilities completes
  assert.equal(bodies.length, 1); assert.equal(bodies[0].provider, 'sarvam');
  assert.ok(errors.includes('provider-changed'), errors.join());
  assert.equal(session.speechMode, 'off', 'replies go back to OFF until chosen again for the new provider');
  assert.equal(session.tts.activeId, 'openai');
  session.destroy();
});
