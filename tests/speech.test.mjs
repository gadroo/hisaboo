import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeechController } from '../web/speech.js';

function fakeEnvironment({ voices = [{ name: 'Test Hindi', lang: 'hi-IN' }] } = {}) {
  const made = [];
  const spoken = [];
  class Recognition {
    constructor() { made.push(this); }
    start() { this.onstart?.(); }
    stop() { this.onend?.(); }
    abort() { this.aborted = true; this.onerror?.({ error: 'aborted' }); this.onend?.(); }
  }
  class Utterance { constructor(text) { this.text = text; } }
  const environment = {
    SpeechRecognition: Recognition,
    SpeechSynthesisUtterance: Utterance,
    speechSynthesis: {
      getVoices: () => voices,
      addEventListener() {}, removeEventListener() {},
      cancel() {},
      speak(utterance) { spoken.push(utterance); utterance.onstart?.(); },
    },
  };
  return { environment, made, spoken };
}

function result(transcript, isFinal = true) {
  return { results: [Object.assign([{ transcript }], { isFinal })] };
}

test('voice adapter returns a final transcript once, without treating interim text as input', () => {
  const fake = fakeEnvironment();
  const final = [];
  const interim = [];
  const controller = new SpeechController({ environment: fake.environment, onTranscript: t => final.push(t), onInterim: t => interim.push(t) });
  controller.start();
  const recognition = fake.made[0];
  recognition.onresult(result('Ramesh', false));
  assert.deepEqual(final, []);
  assert.deepEqual(interim, ['Ramesh']);
  recognition.onresult(result('Ramesh paid 1000'));
  recognition.onresult(result('Ramesh paid 1000'));
  assert.deepEqual(final, ['Ramesh paid 1000']);
  assert.equal(recognition.aborted, true);
  assert.equal(controller.state, 'idle');
  controller.destroy();
});

test('stop aborts recognition and ignores late transcripts', () => {
  const fake = fakeEnvironment();
  const final = [];
  const controller = new SpeechController({ environment: fake.environment, onTranscript: t => final.push(t) });
  controller.start();
  const recognition = fake.made[0];
  controller.stop();
  recognition.onresult(result('late answer'));
  assert.equal(recognition.aborted, true);
  assert.deepEqual(final, []);
  assert.equal(controller.state, 'idle');
  controller.destroy();
});

test('permission denial explains the failure without producing a transcript', () => {
  const fake = fakeEnvironment();
  const errors = [];
  const final = [];
  const controller = new SpeechController({ environment: fake.environment, onError: (code, message) => errors.push({ code, message }), onTranscript: t => final.push(t) });
  controller.start();
  fake.made[0].onerror({ error: 'not-allowed' });
  assert.equal(fake.made[0].aborted, true);
  assert.equal(errors[0].code, 'not-allowed');
  assert.match(errors[0].message, /permission/);
  assert.deepEqual(final, []);
  controller.destroy();
});

test('starting listening cancels speech; stale playback events cannot mark the mic idle', async () => {
  const fake = fakeEnvironment();
  const controller = new SpeechController({ environment: fake.environment, speechMode: 'browser' });
  const speaking = controller.speak('नमस्ते');
  assert.equal(controller.state, 'speaking');
  const utterance = fake.spoken[0];
  controller.start();
  assert.equal(await speaking, false);
  assert.equal(controller.state, 'listening');
  utterance.onerror();
  utterance.onend();
  assert.equal(controller.state, 'listening');
  controller.destroy();
});

test('does not substitute an English voice for missing Hindi speech', async () => {
  const fake = fakeEnvironment({ voices: [{ name: 'English', lang: 'en-US' }] });
  const errors = [];
  const controller = new SpeechController({ environment: fake.environment, speechMode: 'browser', onError: code => errors.push(code) });
  assert.equal(await controller.speak('नमस्ते'), false);
  assert.equal(fake.spoken.length, 0);
  assert.deepEqual(errors, ['voice-unavailable']);
  controller.destroy();
});

test('a voice-loading delay cannot restart playback after the user starts recording', async () => {
  let loaded = false;
  const fake = fakeEnvironment({ voices: [] });
  fake.environment.speechSynthesis.getVoices = () => loaded ? [{ name: 'Hindi', lang: 'hi-IN' }] : [];
  const controller = new SpeechController({ environment: fake.environment, speechMode: 'browser' });
  const speaking = controller.speak('नमस्ते');
  controller.start();
  loaded = true;
  assert.equal(await speaking, false);
  assert.equal(fake.spoken.length, 0);
  assert.equal(controller.state, 'listening');
  controller.destroy();
});

test('missing recognition support is explicit and has no fake success', () => {
  const errors = [];
  const controller = new SpeechController({ environment: {}, onError: code => errors.push(code) });
  assert.equal(controller.start(), false);
  assert.deepEqual(errors, ['unsupported']);
  controller.destroy();
});
