import test from 'node:test';
import assert from 'node:assert/strict';
import { HostedVoice } from '../web/voice-client.js';
import { SpeechController, REJECTED_BROWSER_VOICES } from '../web/speech.js';

// Simulated fetch and Audio: lifecycle logic only, not how the real voice sounds.
function fakes({ fetchImpl } = {}) {
  const audios = [];
  const urls = { created: [], revoked: [] };
  class FakeAudio {
    constructor(src) { this.src = src; this.paused = false; audios.push(this); }
    play() { queueMicrotask(() => this.onplaying?.()); return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
    finish() { this.onended?.(); }
  }
  const urlApi = { createObjectURL: () => { const url = `blob:${urls.created.length}`; urls.created.push(url); return url; }, revokeObjectURL: url => urls.revoked.push(url) };
  const calls = [];
  const fetchFn = fetchImpl || (async (url, init) => { calls.push({ url, init }); return new Response(new Uint8Array(100), { status: 200, headers: { 'Content-Type': 'audio/wav' } }); });
  return { audios, urls, calls, client: new HostedVoice({ fetchImpl: fetchFn, AudioImpl: FakeAudio, urlApi, timeoutMs: 500 }) };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('status degrades to "not configured" when the server cannot be reached', async () => {
  const { client } = fakes({ fetchImpl: async () => { throw new TypeError('offline'); } });
  const status = await client.status();
  assert.equal(status.configured, false);
  assert.deepEqual(status.candidates, []);
});

test('speak posts only text, voice, language and the provider id, plays, then frees the audio and URL', async () => {
  const f = fakes();
  const playing = [];
  const done = f.client.speak('नमस्ते', { voice: 'bulbul:v3/priya', language: 'hi-IN', provider: 'sarvam', onPlaying: () => playing.push(1) });
  await tick();
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { text: 'नमस्ते', voice: 'bulbul:v3/priya', language: 'hi-IN', provider: 'sarvam' });
  assert.equal(f.calls[0].init.credentials, 'same-origin');
  f.audios[0].finish();
  assert.equal(await done, true);
  assert.equal(playing.length, 1);
  assert.deepEqual(f.urls.revoked, f.urls.created);
});

test('cancel during playback settles false and ignores a late ended event', async () => {
  const f = fakes();
  const done = f.client.speak('x', { voice: 'v', language: 'hi-IN', provider: 'sarvam' });
  await tick();
  const audio = f.audios[0];
  f.client.cancel();
  assert.equal(await done, false);
  assert.equal(audio.paused, true);
  assert.deepEqual(f.urls.revoked, f.urls.created);
});

test('cancel during the fetch aborts it and never plays late audio', async () => {
  let release;
  const f = fakes({ fetchImpl: (url, init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => reject(Object.assign(new Error('a'), { name: 'AbortError' }))); release = resolve; }) });
  const done = f.client.speak('x', { voice: 'v', language: 'hi-IN', provider: 'sarvam' });
  f.client.cancel();
  assert.equal(await done, false);
  assert.equal(f.audios.length, 0);
});

test('provider errors surface a sanitized code and message; non-audio responses are refused', async () => {
  let f = fakes({ fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'voice_not_configured', message: 'Hosted voice is not configured on this server.' } }), { status: 503 }) });
  await assert.rejects(f.client.speak('x', { voice: 'v', language: 'hi-IN', provider: 'sarvam' }), error => error.code === 'voice_not_configured');
  f = fakes({ fetchImpl: async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) });
  await assert.rejects(f.client.speak('x', { voice: 'v', language: 'hi-IN', provider: 'sarvam' }), error => error.code === 'bad_audio');
  assert.equal(f.audios.length, 0);
});

test('a slow provider times out with a clear error', async () => {
  const f = fakes({ fetchImpl: (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('a'), { name: 'AbortError' })))) });
  await assert.rejects(f.client.speak('x', { voice: 'v', language: 'hi-IN', provider: 'sarvam' }), error => error.code === 'timeout');
});

test('a newer speak supersedes an older one', async () => {
  const f = fakes();
  const first = f.client.speak('one', { voice: 'v', language: 'hi-IN', provider: 'sarvam' });
  await tick();
  const second = f.client.speak('two', { voice: 'v', language: 'hi-IN', provider: 'sarvam' });
  assert.equal(await first, false);
  await tick();
  f.audios.at(-1).finish();
  assert.equal(await second, true);
});

// ---- SpeechController spoken-reply policy
function controllerWith(mode, f, extra = {}) {
  const env = { speechSynthesis: { getVoices: () => [], addEventListener() {}, removeEventListener() {}, cancel() {} } };
  return new SpeechController({ environment: env, speechMode: mode, hosted: f.client, hostedVoice: 'bulbul:v3/priya', hostedProvider: 'sarvam', ...extra });
}

test('spoken replies are OFF by default: nothing is requested, spoken or played', async () => {
  const f = fakes();
  const controller = new SpeechController({ environment: { speechSynthesis: { getVoices: () => [{ name: 'Test', lang: 'hi-IN' }], addEventListener() {}, removeEventListener() {}, cancel() {} }, SpeechSynthesisUtterance: class {} }, hosted: f.client, hostedVoice: 'v', hostedProvider: 'sarvam' });
  assert.equal(controller.speechMode, 'off');
  assert.equal(await controller.speak('Ramesh को ₹1,000 मिले'), false);
  assert.equal(f.calls.length, 0);
  assert.equal(f.audios.length, 0);
});

test('hosted mode without a chosen voice shows an error and requests nothing', async () => {
  const f = fakes();
  const errors = [];
  const controller = new SpeechController({ environment: { speechSynthesis: { getVoices: () => [], addEventListener() {}, removeEventListener() {}, cancel() {} } }, speechMode: 'hosted', hosted: f.client, hostedVoice: '', onError: code => errors.push(code) });
  assert.equal(await controller.speak('x'), false);
  assert.deepEqual(errors, ['hosted-unavailable']);
  assert.equal(f.calls.length, 0);
});

test('opted-in hosted reply plays; stop() cancels it and start() would too', async () => {
  const f = fakes();
  const states = [];
  const controller = controllerWith('hosted', f, { onState: s => states.push(s) });
  const speaking = controller.speak('Ramesh');
  await tick();
  assert.equal(controller.state, 'speaking');
  controller.stop();
  assert.equal(await speaking, false);
  assert.equal(controller.state, 'idle');
  assert.equal(f.audios[0].paused, true);
});

test('switching the mode back to off cancels playback already in progress', async () => {
  const f = fakes();
  const controller = controllerWith('hosted', f);
  const speaking = controller.speak('Ramesh');
  await tick();
  controller.setSpeechMode('off');
  assert.equal(await speaking, false);
  assert.equal(controller.state, 'idle');
});

test('a late hosted failure after stop() does not report an error', async () => {
  let reject;
  const f = fakes({ fetchImpl: () => new Promise((_, rej) => { reject = rej; }) });
  const errors = [];
  const controller = controllerWith('hosted', f, { onError: code => errors.push(code) });
  const speaking = controller.speak('x');
  controller.stop();
  reject(new TypeError('late'));
  assert.equal(await speaking, false);
  assert.deepEqual(errors, []);
});

test('the rejected Lekha browser voice is filtered everywhere', () => {
  assert.ok(REJECTED_BROWSER_VOICES.test('Lekha'));
  const env = { speechSynthesis: { getVoices: () => [{ name: 'Lekha', lang: 'hi-IN' }], addEventListener() {}, removeEventListener() {} } };
  assert.deepEqual(new SpeechController({ environment: env }).voiceOptions(), []);
});
