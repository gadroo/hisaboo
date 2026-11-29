import test from 'node:test';
import assert from 'node:assert/strict';
import { HostedRecorder, pickRecordingType } from '../web/recorder.js';

// Simulated microphone, MediaRecorder and fetch: this checks lifecycle logic only. It is not
// a real microphone pass.
function fakeEnvironment({ types = ['audio/webm;codecs=opus'], getUserMedia, fetchImpl } = {}) {
  const tracks = [];
  const recorders = [];
  class FakeRecorder {
    static isTypeSupported(type) { return types.includes(type); }
    constructor(stream, options) { this.stream = stream; this.options = options; this.state = 'inactive'; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { if (this.state === 'inactive') return; this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
    emit(size = 4000) { this.ondataavailable?.({ data: new Blob([new Uint8Array(size)], { type: this.options.mimeType }) }); }
  }
  const fetchCalls = [];
  const env = {
    MediaRecorder: FakeRecorder,
    navigator: { mediaDevices: { getUserMedia: getUserMedia || (async () => { const track = { stopped: false, stop() { this.stopped = true; } }; tracks.push(track); return { getTracks: () => [track] }; }) } },
    fetch: fetchImpl || (async (url, init) => { fetchCalls.push({ url, init }); return new Response(JSON.stringify({ transcript: 'Ramesh ke yahan 3 din kaam kiya', model: 'saaras:v4', language: 'hi-IN' }), { status: 200 }); }),
  };
  return { env, tracks, recorders, fetchCalls };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

test('picks only a documented, browser-supported container', () => {
  assert.equal(pickRecordingType({ isTypeSupported: t => t === 'audio/mp4' }), 'audio/mp4');
  assert.equal(pickRecordingType({ isTypeSupported: () => false }), '');
  assert.equal(pickRecordingType(undefined), '');
});

test('unsupported browsers report an error and never request the microphone', async () => {
  const fake = fakeEnvironment({ types: [] });
  let asked = false;
  fake.env.navigator.mediaDevices.getUserMedia = async () => { asked = true; };
  const errors = [];
  const recorder = new HostedRecorder({ environment: fake.env, onError: code => errors.push(code) });
  assert.equal(recorder.supported, false);
  assert.equal(await recorder.start({ provider: 'sarvam' }), false);
  assert.deepEqual(errors, ['unsupported']);
  assert.equal(asked, false);
});

test('record -> stop -> upload yields a transcript, with the true container type and language', async () => {
  const fake = fakeEnvironment();
  const states = [];
  const transcripts = [];
  const recorder = new HostedRecorder({ environment: fake.env, onState: s => states.push(s), onTranscript: t => transcripts.push(t) });
  recorder.setLanguage('en-IN');
  assert.equal(await recorder.start({ provider: 'sarvam' }), true);
  assert.equal(fake.recorders[0].options.mimeType, 'audio/webm;codecs=opus');
  fake.recorders[0].emit();
  await new Promise(resolve => setTimeout(resolve, 650));
  recorder.stop();
  await settle();
  assert.deepEqual(transcripts, ['Ramesh ke yahan 3 din kaam kiya']);
  assert.deepEqual(states, ['requesting', 'recording', 'uploading', 'idle']);
  assert.equal(fake.fetchCalls[0].url, '/api/voice/transcribe?language=en-IN&provider=sarvam');
  assert.equal(fake.fetchCalls[0].init.headers['Content-Type'], 'audio/webm');
  assert.equal(fake.fetchCalls[0].init.body.size, 4000);
  assert.ok(fake.tracks.every(track => track.stopped), 'microphone tracks are released');
});

test('cancel while recording discards audio, releases the mic and never uploads', async () => {
  const fake = fakeEnvironment();
  const transcripts = [];
  const recorder = new HostedRecorder({ environment: fake.env, onTranscript: t => transcripts.push(t) });
  await recorder.start({ provider: 'sarvam' });
  fake.recorders[0].emit();
  recorder.cancel();
  await settle();
  assert.equal(recorder.state, 'idle');
  assert.equal(fake.fetchCalls.length, 0);
  assert.deepEqual(transcripts, []);
  assert.ok(fake.tracks.every(track => track.stopped));
});

test('cancel during upload aborts the request and ignores the late response', async () => {
  let release;
  let aborted = false;
  const fake = fakeEnvironment({ fetchImpl: (url, init) => new Promise(resolve => { init.signal.addEventListener('abort', () => { aborted = true; }); release = () => resolve(new Response(JSON.stringify({ transcript: 'late' }), { status: 200 })); }) });
  const transcripts = [];
  const errors = [];
  const recorder = new HostedRecorder({ environment: fake.env, onTranscript: t => transcripts.push(t), onError: c => errors.push(c) });
  await recorder.start({ provider: 'sarvam' });
  fake.recorders[0].emit();
  await new Promise(resolve => setTimeout(resolve, 650));
  recorder.stop();
  await settle();
  assert.equal(recorder.state, 'uploading');
  recorder.cancel();
  release();
  await settle();
  assert.equal(aborted, true);
  assert.deepEqual(transcripts, []);
  assert.deepEqual(errors, []);
});

test('a stale recording cannot deliver after a new one starts', async () => {
  const fake = fakeEnvironment();
  const transcripts = [];
  const recorder = new HostedRecorder({ environment: fake.env, onTranscript: t => transcripts.push(t) });
  await recorder.start({ provider: 'sarvam' });
  const first = fake.recorders[0];
  first.emit();
  recorder.cancel();
  await recorder.start({ provider: 'sarvam' });
  first.onstop?.();
  first.emit();
  await settle();
  assert.equal(fake.fetchCalls.length, 0);
  assert.equal(recorder.state, 'recording');
  recorder.cancel();
});

test('the recording limit stops capture automatically', async () => {
  const fake = fakeEnvironment();
  const recorder = new HostedRecorder({ environment: fake.env, maxMs: 700, onTranscript: () => {} });
  await recorder.start({ provider: 'sarvam' });
  fake.recorders[0].emit();
  await new Promise(resolve => setTimeout(resolve, 800));
  await settle();
  assert.equal(fake.fetchCalls.length, 1);
  assert.equal(recorder.state, 'idle');
});

test('microphone failures map to clear messages and release resources', async () => {
  for (const [name, code] of [['NotAllowedError', 'mic-denied'], ['NotFoundError', 'mic-missing'], ['NotReadableError', 'mic-busy'], ['WeirdError', 'mic-failed']]) {
    const fake = fakeEnvironment({ getUserMedia: async () => { throw Object.assign(new Error('x'), { name }); } });
    const errors = [];
    const recorder = new HostedRecorder({ environment: fake.env, onError: (c, m) => errors.push([c, m]) });
    assert.equal(await recorder.start({ provider: 'sarvam' }), false);
    assert.equal(errors[0][0], code);
    assert.match(errors[0][1], /type/i);
    assert.equal(recorder.state, 'idle');
  }
});

test('permission resolving after cancel releases the late stream and starts nothing', async () => {
  let grant;
  const track = { stopped: false, stop() { this.stopped = true; } };
  const fake = fakeEnvironment({ getUserMedia: () => new Promise(resolve => { grant = () => resolve({ getTracks: () => [track] }); }) });
  const recorder = new HostedRecorder({ environment: fake.env });
  const started = recorder.start({ provider: 'sarvam' });
  recorder.cancel();
  grant();
  assert.equal(await started, false);
  assert.equal(track.stopped, true);
  assert.equal(fake.recorders.length, 0);
});

test('too-short recordings are not uploaded', async () => {
  const fake = fakeEnvironment();
  const errors = [];
  const recorder = new HostedRecorder({ environment: fake.env, onError: c => errors.push(c) });
  await recorder.start({ provider: 'sarvam' });
  fake.recorders[0].emit();
  recorder.stop();
  await settle();
  assert.deepEqual(errors, ['too-short']);
  assert.equal(fake.fetchCalls.length, 0);
  assert.ok(fake.tracks.every(track => track.stopped));
});

test('provider, network and empty-transcript failures are reported without a transcript', async () => {
  const cases = [
    [async () => new Response(JSON.stringify({ error: { code: 'provider_quota', message: 'No credits.' } }), { status: 502 }), 'provider_quota'],
    [async () => { throw new TypeError('offline'); }, 'network'],
    [async () => new Response('<html>', { status: 200 }), 'bad-response'],
    [async () => new Response(JSON.stringify({ transcript: '   ' }), { status: 200 }), 'empty-transcript'],
  ];
  for (const [fetchImpl, expected] of cases) {
    const fake = fakeEnvironment({ fetchImpl });
    const errors = [];
    const transcripts = [];
    const recorder = new HostedRecorder({ environment: fake.env, onError: c => errors.push(c), onTranscript: t => transcripts.push(t) });
    await recorder.start({ provider: 'sarvam' });
    fake.recorders[0].emit();
    await new Promise(resolve => setTimeout(resolve, 650));
    recorder.stop();
    await settle();
    assert.deepEqual(errors, [expected]);
    assert.deepEqual(transcripts, []);
    assert.equal(recorder.state, 'idle');
  }
});

test('a second start while busy is ignored', async () => {
  const fake = fakeEnvironment();
  const recorder = new HostedRecorder({ environment: fake.env });
  await recorder.start({ provider: 'sarvam' });
  assert.equal(await recorder.start({ provider: 'sarvam' }), false);
  assert.equal(fake.recorders.length, 1);
  recorder.cancel();
});
