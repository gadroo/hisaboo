// Hosted transcription capture: getUserMedia + MediaRecorder -> this app's own server ->
// Sarvam. Recording starts only from an explicit call (the mic button). Nothing is saved
// here; the transcript goes back to the caller, which feeds the conservative interpreter.
export const MAX_RECORDING_MS = 25000; // provider REST limit is 30 s
export const MIN_RECORDING_MS = 600;
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
// Containers the provider documents AND browsers produce. Order = preference.
export const RECORDING_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];

export class RecorderError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function pickRecordingType(MediaRecorderImpl) {
  if (!MediaRecorderImpl?.isTypeSupported) return '';
  return RECORDING_TYPES.find(type => MediaRecorderImpl.isTypeSupported(type)) || '';
}

const MIC_MESSAGES = {
  NotAllowedError: ['mic-denied', 'Microphone permission was not granted. Allow it in the browser, or type instead.'],
  SecurityError: ['mic-denied', 'The browser blocked microphone access on this page. Type instead.'],
  NotFoundError: ['mic-missing', 'No microphone was found. Connect one, or type instead.'],
  OverconstrainedError: ['mic-missing', 'No usable microphone was found. Type instead.'],
  NotReadableError: ['mic-busy', 'The microphone is in use by another app. Close it and try again, or type.'],
  AbortError: ['mic-busy', 'The microphone could not start. Try again, or type.'],
};

export class HostedRecorder {
  constructor({ environment = globalThis, onState = () => {}, onTranscript = () => {}, onError = () => {}, maxMs = MAX_RECORDING_MS, uploadTimeoutMs = 35000 } = {}) {
    this.env = environment;
    this.callbacks = { onState, onTranscript, onError };
    this.maxMs = maxMs;
    this.uploadTimeoutMs = uploadTimeoutMs;
    this.language = 'hi-IN';
    this.state = 'idle'; // idle | requesting | recording | uploading
    this.generation = 0;
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
    this.timer = null;
    this.startedAt = 0;
    this.abort = null;
  }

  get supported() {
    return Boolean(this.env.navigator?.mediaDevices?.getUserMedia && this.env.MediaRecorder && pickRecordingType(this.env.MediaRecorder) && this.env.fetch);
  }

  setLanguage(language) { this.language = language; }

  setState(state) { this.state = state; this.callbacks.onState(state); }

  fail(generation, code, message) {
    if (generation !== this.generation) return;
    this.cleanup();
    this.setState('idle');
    this.callbacks.onError(code, message);
  }

  releaseTracks() {
    const stream = this.stream;
    this.stream = null;
    stream?.getTracks().forEach(track => { try { track.stop(); } catch { /* Already ended. */ } });
  }

  cleanup() {
    clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
    this.abort = null;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* Already stopped. */ }
    }
    this.releaseTracks();
    this.chunks = [];
  }

  // Cancel at any stage: the recording is discarded, every late callback is ignored and the
  // microphone is released. Never produces a transcript.
  cancel() {
    this.generation += 1;
    this.cleanup();
    if (this.state !== 'idle') this.setState('idle');
  }

  // `provider` is the speech provider id the person consented to for THIS recording. It is captured here, before the
  // microphone opens, and sent with the upload: the server refuses (409) if it now uses a different provider.
  async start({ provider = '' } = {}) {
    if (this.state !== 'idle') return false;
    this.generation += 1;
    const generation = this.generation;
    if (!provider || typeof provider !== 'string') {
      this.callbacks.onError('unavailable', 'No transcription provider is available to consent to. Type instead.');
      return false;
    }
    if (!this.supported) {
      this.callbacks.onError('unsupported', 'Recording is not available in this browser. Type instead.');
      return false;
    }
    this.setState('requesting');
    let stream;
    try {
      stream = await this.env.navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (error) {
      const [code, message] = MIC_MESSAGES[error?.name] || ['mic-failed', 'The microphone could not start. Type instead.'];
      this.fail(generation, code, message);
      return false;
    }
    if (generation !== this.generation) { stream.getTracks().forEach(track => track.stop()); return false; }
    this.stream = stream;
    const mimeType = pickRecordingType(this.env.MediaRecorder);
    let recorder;
    try { recorder = new this.env.MediaRecorder(stream, { mimeType }); }
    catch { this.fail(generation, 'recorder-failed', 'Recording could not start in this browser. Type instead.'); return false; }
    this.recorder = recorder;
    this.chunks = [];
    recorder.ondataavailable = event => {
      if (generation !== this.generation || !event.data?.size) return;
      this.chunks.push(event.data);
      if (this.chunks.reduce((sum, part) => sum + part.size, 0) > MAX_UPLOAD_BYTES) this.fail(generation, 'too-large', 'The recording got too large. Try a shorter one.');
    };
    recorder.onerror = () => this.fail(generation, 'recorder-failed', 'Recording stopped unexpectedly. Nothing was sent.');
    recorder.onstop = () => this.finish(generation, mimeType, provider);
    try { recorder.start(1000); }
    catch { this.fail(generation, 'recorder-failed', 'Recording could not start. Type instead.'); return false; }
    this.startedAt = Date.now();
    this.setState('recording');
    this.timer = setTimeout(() => this.stop(), this.maxMs);
    return true;
  }

  // Ends the recording; the audio is then sent for transcription.
  stop() {
    if (this.state !== 'recording' || !this.recorder) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.tooShort = Date.now() - this.startedAt < MIN_RECORDING_MS;
    try { this.recorder.stop(); } catch { this.fail(this.generation, 'recorder-failed', 'Recording could not be stopped cleanly.'); }
  }

  async finish(generation, requestedType, provider) {
    if (generation !== this.generation) return;
    const parts = this.chunks;
    const type = (parts[0]?.type || requestedType || '').split(';')[0] || 'audio/webm';
    this.chunks = [];
    this.recorder = null;
    this.releaseTracks();
    const blob = new Blob(parts, { type });
    if (this.tooShort || blob.size < 256) {
      this.setState('idle');
      this.callbacks.onError('too-short', 'That was too short to hear. Press the mic and speak, or type.');
      return;
    }
    if (blob.size > MAX_UPLOAD_BYTES) { this.setState('idle'); this.callbacks.onError('too-large', 'The recording got too large. Try a shorter one.'); return; }
    this.setState('uploading');
    const controller = new AbortController();
    this.abort = controller;
    const timer = setTimeout(() => controller.abort(), this.uploadTimeoutMs);
    try {
      const response = await this.env.fetch(`/api/voice/transcribe?language=${encodeURIComponent(this.language)}&provider=${encodeURIComponent(provider)}`, {
        method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: controller.signal, headers: { 'Content-Type': type }, body: blob,
      });
      if (generation !== this.generation) return;
      let body = null;
      try { body = await response.json(); } catch { /* Handled below. */ }
      if (generation !== this.generation) return;
      if (!response.ok) throw new RecorderError(body?.error?.code || 'provider-failed', body?.error?.message || 'Hosted transcription failed. Type instead.');
      if (typeof body?.transcript !== 'string') throw new RecorderError('bad-response', 'Hosted transcription returned something unusable. Type instead.');
      this.abort = null;
      this.setState('idle');
      const transcript = body.transcript.trim();
      if (!transcript) this.callbacks.onError('empty-transcript', 'Nothing could be heard clearly. Try again closer to the phone, or type.');
      else this.callbacks.onTranscript(transcript, { model: body.model, language: body.language });
    } catch (error) {
      if (generation !== this.generation) return;
      this.abort = null;
      const aborted = error?.name === 'AbortError';
      this.fail(generation, error instanceof RecorderError ? error.code : aborted ? 'timeout' : 'network',
        error instanceof RecorderError ? error.message : aborted ? 'Hosted transcription took too long. Nothing was saved; type instead.' : 'Could not reach the hosted transcription service. Nothing was saved; type instead.');
    } finally {
      clearTimeout(timer);
    }
  }
}
