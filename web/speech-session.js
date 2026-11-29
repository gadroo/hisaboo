// Neutral speech session shared by the wage notebook and the business book. It owns capture (hosted recording or the
// browser's recognizer), optional spoken replies and the context guard. It knows nothing about ledgers, drafts or any
// vendor: provider names, voices and disclosures arrive from /api/voice/status (derived from the server registry).
//
// Context guard: setContext() is called whenever the screen, mode, draft or language changes. It cancels capture and
// playback and bumps a counter, so a transcript or audio that arrives late is dropped instead of touching another draft.
import { HostedVoice } from './voice-client.js';
import { HostedRecorder } from './recorder.js';
import { SpeechController } from './speech.js';

// Pure: turn the server status into the options a screen may show. No hand-kept provider lists in UI code.
export function describeProviders(status, kind) {
  const group = status?.[kind];
  const providers = Array.isArray(group?.providers) ? group.providers : [];
  const active = providers.find(item => item.active) || null;
  return {
    active,
    activeId: active?.id || '',
    available: Boolean(active?.configured),
    reason: active ? active.reason : (group?.problem || status?.reason || 'Hosted voice is not available.'),
    others: providers.filter(item => !item.active).map(item => ({ id: item.id, label: item.label, configured: item.configured, verification: item.verification, reason: item.reason })),
    disclosure: active?.privacy?.disclosure || '',
    verification: active?.verification || '',
    voices: (kind === 'tts' && active?.configured ? active.voices : []) || [],
  };
}
export const voicesForLanguage = (voices, language) => voices.filter(voice => voice.languages.includes(language));

export class SpeechSession {
  constructor({ language = 'hi-IN', environment = globalThis, hosted = new HostedVoice(), onTranscript = () => {}, onInterim = () => {}, onState = () => {}, onError = () => {} } = {}) {
    Object.assign(this, { env: environment, hosted, language, callbacks: { onTranscript, onInterim, onState, onError } });
    this.context = 0;
    this.status = { configured: false, candidates: [], stt: { providers: [] }, tts: { providers: [] } };
    this.consented = new Set(); // `${kind}:${providerId}`: switching provider asks again
    this.speechMode = 'off';
    this.recorder = new HostedRecorder({
      environment,
      onState: state => this.callbacks.onState(this.state),
      onTranscript: (text, meta) => this.deliver(text, meta, this.captureContext),
      onError: (code, message) => (code === 'provider_not_active' ? this.providerChanged('stt', message, this.captureContext) : this.fail(code, message, this.captureContext)),
    });
    this.speech = new SpeechController({
      language, speechMode: 'off', hosted, environment,
      onTranscript: text => this.deliver(text, { source: 'browser' }, this.captureContext),
      onInterim: text => this.callbacks.onInterim(text),
      onState: () => this.callbacks.onState(this.state),
      onError: (code, message) => (code === 'provider_not_active' ? this.providerChanged('tts', message, this.context) : this.callbacks.onError(code, message)),
    });
    this.captureContext = 0;
    this.captureProvider = '';
  }

  async init() { this.status = await this.hosted.status(); return this.status; }
  get stt() { return describeProviders(this.status, 'stt'); }
  get tts() { return describeProviders(this.status, 'tts'); }
  get state() {
    const rec = this.recorder.state;
    if (rec !== 'idle') return rec;
    return this.speech.state; // idle | listening | preparing | speaking
  }
  get browserRecognitionSupported() { return this.speech.supported; }
  get hostedRecordingSupported() { return this.recorder.supported; }

  inputOptions() {
    const stt = this.stt;
    const hostedReady = stt.available && this.hostedRecordingSupported;
    return [
      { id: 'hosted', label: stt.active ? `Hosted transcription (${stt.active.label})` : 'Hosted transcription', available: hostedReady, reason: hostedReady ? '' : !stt.available ? stt.reason : 'This browser cannot record audio.', providerId: stt.activeId, disclosure: stt.disclosure },
      { id: 'browser', label: 'Browser recognition (the browser vendor’s own service; not offline)', available: this.browserRecognitionSupported, reason: this.browserRecognitionSupported ? '' : 'This browser has no speech recognition.', providerId: 'browser', disclosure: 'Your browser decides where audio is processed; many browsers send it to their vendor’s servers.' },
    ];
  }
  needsConsent(mode) { const option = this.inputOptions().find(item => item.id === mode); return !option || !this.consented.has(`stt:${option.providerId}`); }
  grantConsent(mode) { const option = this.inputOptions().find(item => item.id === mode); if (option) this.consented.add(`stt:${option.providerId}`); }

  // The server answered 409: it now uses a different provider than the one the person consented to. Nothing was sent
  // anywhere else and nothing is retried. Refresh capabilities, withdraw the old consent / voice choice, and say so.
  async providerChanged(kind, message, ctx) {
    if (kind === 'stt') { this.consented.delete(`stt:${this.captureProvider}`); this.recorder.cancel(); }
    else this.setSpeechMode('off', '', '');
    await this.init();
    // the refresh may also show a different reply provider than the one the chosen voice belongs to
    if (this.speech.hostedProvider && this.speech.hostedProvider !== this.tts.activeId) this.setSpeechMode('off', '', '');
    this.callbacks.onState(this.state);
    if (ctx === this.context) this.callbacks.onError('provider-changed', `${message || 'The speech provider on this server changed. Nothing was sent.'} Check the privacy note for the new provider and tick it again to continue.`);
  }

  setLanguage(language) { this.language = language; this.recorder.setLanguage(language); this.speech.setLanguage(language); this.setContext(); }

  // The screen / mode / draft changed: nothing in flight may reach the new context.
  setContext() { this.context += 1; this.cancel(); return this.context; }

  fail(code, message, ctx) { if (ctx === this.context) this.callbacks.onError(code, message); }
  deliver(text, meta, ctx) { if (ctx !== this.context) return; this.callbacks.onTranscript(text, meta); }

  async start(mode) {
    this.cancel();
    this.captureContext = this.context;
    if (this.needsConsent(mode)) { this.callbacks.onError('consent-required', 'Tick the privacy note for this voice option first. You can always type instead.'); return false; }
    const option = this.inputOptions().find(item => item.id === mode);
    if (!option?.available) { this.callbacks.onError('unavailable', option?.reason || 'That voice input is not available. Type instead.'); return false; }
    this.hosted.cancel(); // a reply or audition stops before a microphone opens
    if (mode === 'hosted') { this.captureProvider = option.providerId; this.recorder.setLanguage(this.language); return this.recorder.start({ provider: option.providerId }); }
    this.speech.start();
    return true;
  }
  stop() { if (this.recorder.state === 'recording') this.recorder.stop(); else this.speech.stop(); }
  cancel() { this.recorder.cancel(); this.speech.stop(); this.hosted.cancel(); this.callbacks.onInterim(''); }

  // `provider` is the TTS provider the voice was chosen for; it travels with every spoken reply.
  setSpeechMode(mode, voice = '', provider = '') { this.speechMode = mode; this.speech.setSpeechMode(mode, { hostedVoice: voice, hostedProvider: provider }); }
  // Spoken replies: only when a person turned them on. The caller passes the context the reply belongs to.
  async speak(text, ctx = this.context) {
    if (this.speechMode === 'off' || ctx !== this.context) return false;
    return this.speech.speak(text);
  }

  // Plays a vendored example when one exists (no provider request). Live audition is a separate, explicit call.
  async playSample(voice) {
    if (!voice?.sample) return false;
    this.cancel();
    const audio = new this.env.Audio(voice.sample);
    this.sampleAudio = audio;
    await new Promise((resolve, reject) => { audio.onended = resolve; audio.onerror = () => reject(new Error('The example audio could not be played.')); Promise.resolve(audio.play()).catch(reject); });
    return true;
  }
  stopSample() { try { this.sampleAudio?.pause(); } catch { /* done */ } this.sampleAudio = null; }
  destroy() { this.setContext(); this.stopSample(); this.speech.destroy(); }
}
