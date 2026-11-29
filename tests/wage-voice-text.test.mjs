import test from 'node:test';
import assert from 'node:assert/strict';
import { wageVoiceCopy } from '../web/wage-voice-text.js';
import { imageDimensions } from '../web/biz/ocr.js';
import { readFileSync } from 'node:fs';

const provider = (id, label, over = {}) => ({ id, label, active: false, configured: true, privacy: { disclosure: `Audio goes to ${label}.` }, voices: [], ...over });
const status = (stt, tts) => ({
  transcription: { model: 'm-1', maxSeconds: 25 },
  stt: { providers: [provider('sarvam', 'Sarvam', { active: stt === 'sarvam' }), provider('openai', 'OpenAI', { active: stt === 'openai' })] },
  tts: { providers: [provider('sarvam', 'Sarvam', { active: tts === 'sarvam' }), provider('openai', 'OpenAI', { active: tts === 'openai' })] },
});

test('wage page voice wording names the ACTIVE provider, independently for stt and tts', () => {
  const openai = wageVoiceCopy(status('openai', 'sarvam'), 'hosted');
  for (const text of [openai.consent, openai.inputNote, openai.uploading, openai.hostedInputOption, openai.intro]) { assert.match(text, /OpenAI/); assert.doesNotMatch(text, /Sarvam/); }
  assert.match(openai.hostedOutputOption, /Sarvam/); // tts is a different, independently chosen provider
  const sarvam = wageVoiceCopy(status('sarvam', 'openai'), 'hosted');
  assert.match(sarvam.consent, /Sarvam/); assert.doesNotMatch(sarvam.consent, /OpenAI/);
  assert.notEqual(openai.consentKey, sarvam.consentKey); // consent for one destination never carries to another
  assert.equal(wageVoiceCopy(status('openai', 'openai'), 'browser').consentKey, 'stt:browser');
});

test('wage page static html and app code contain no hard-coded vendor name', () => {
  for (const file of ['../web/index.html', '../web/app.js', '../web/wage-voice-text.js']) assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /Sarvam|OpenAI/, file);
});

test('image size is read from the header before any decode', () => {
  const png = new Uint8Array(33); png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(png.buffer).setUint32(16, 9000); new DataView(png.buffer).setUint32(20, 8000);
  assert.deepEqual(imageDimensions(png), { width: 9000, height: 8000 });
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x0b, 0xb8, 0x0f, 0xa0, 3, 0, 0, 0]);
  assert.deepEqual(imageDimensions(jpeg), { width: 4000, height: 3000 });
  assert.equal(imageDimensions(png.slice(0, 12)), null);
});
