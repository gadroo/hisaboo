// Voice the user rejected after listening to it. It is never selected, listed or used as a fallback.
export const REJECTED_BROWSER_VOICES = /\blekha\b/i;
export const SPEECH_MODES = ['off', 'browser', 'hosted'];

// Speaking is OFF unless a person explicitly turns it on: wage and employer details
// must never become audible by default. This class never touches ledger data.
export class SpeechController {
  constructor({ language = 'hi-IN', speechMode = 'off', hosted = null, hostedVoice = '', hostedProvider = '', browserVoiceName = '', onTranscript = () => {}, onInterim = () => {}, onState = () => {}, onError = () => {}, onVoices = () => {}, environment = globalThis } = {}) {
    this.env = environment;
    this.language = language;
    this.speechMode = SPEECH_MODES.includes(speechMode) ? speechMode : 'off';
    this.hosted = hosted;
    this.hostedVoice = hostedVoice;
    this.hostedProvider = hostedProvider;
    this.browserVoiceName = browserVoiceName;
    this.callbacks = { onTranscript, onInterim, onState, onError, onVoices };
    this.recognition = null;
    this.generation = 0;
    this.speechGeneration = 0;
    this.state = 'idle';
    this.speechTimer = null;
    this.listeningTimer = null;
    this.finishSpeech = null;
    this.handleVoices = () => this.callbacks.onVoices(this.voiceOptions());
    this.env.speechSynthesis?.addEventListener('voiceschanged', this.handleVoices);
    this.handleVoices();
  }

  get supported() { return Boolean(this.env.SpeechRecognition || this.env.webkitSpeechRecognition); }

  setLanguage(language) {
    this.stop();
    this.language = language;
    this.handleVoices();
  }

  setSpeechMode(mode, { hostedVoice = this.hostedVoice, hostedProvider = this.hostedProvider, browserVoiceName = this.browserVoiceName } = {}) {
    const next = SPEECH_MODES.includes(mode) ? mode : 'off';
    if (next !== this.speechMode) this.cancelSpeech();
    this.speechMode = next;
    this.hostedVoice = hostedVoice;
    this.hostedProvider = hostedProvider;
    this.browserVoiceName = browserVoiceName;
    if (this.state === 'speaking' || this.state === 'preparing') this.setState('idle');
  }

  voiceOptions() {
    const prefix = this.language.split('-')[0];
    const voices = this.env.speechSynthesis?.getVoices() || [];
    return voices.filter(voice => voice.lang.toLowerCase().startsWith(prefix) && !REJECTED_BROWSER_VOICES.test(voice.name || ''));
  }

  setState(state) {
    this.state = state;
    this.callbacks.onState(state);
  }

  stop() {
    this.generation += 1;
    clearTimeout(this.listeningTimer);
    this.listeningTimer = null;
    const recognition = this.recognition;
    this.recognition = null;
    if (recognition) {
      try { recognition.abort(); } catch { /* A finished recognizer can reject abort. */ }
    }
    this.cancelSpeech();
    this.setState('idle');
  }

  start() {
    this.stop();
    const Recognizer = this.env.SpeechRecognition || this.env.webkitSpeechRecognition;
    if (!Recognizer) {
      this.callbacks.onError('unsupported', 'Voice recognition is unavailable in this browser. You can type instead.');
      return false;
    }
    const generation = this.generation;
    const recognition = new Recognizer();
    this.recognition = recognition;
    recognition.lang = this.language;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    let delivered = false;
    recognition.onstart = () => {
      if (generation !== this.generation) return;
      this.setState('listening');
      this.listeningTimer = setTimeout(() => {
        if (generation !== this.generation || delivered) return;
        this.stop();
        this.callbacks.onError('timeout', 'No clear answer was received. Try again, or type it.');
      }, 12000);
    };
    recognition.onresult = event => {
      if (generation !== this.generation || delivered) return;
      const final = [];
      const interim = [];
      for (let index = 0; index < event.results.length; index += 1) {
        const result = event.results[index];
        (result.isFinal ? final : interim).push(result[0].transcript);
      }
      this.callbacks.onInterim(interim.join(' ').trim());
      if (!final.length) return;
      delivered = true;
      const transcript = final.join(' ').trim();
      clearTimeout(this.listeningTimer);
      try { recognition.abort(); } catch { /* The final transcript is already captured. */ }
      this.recognition = null;
      this.setState('idle');
      if (transcript) this.callbacks.onTranscript(transcript);
    };
    recognition.onerror = event => {
      if (generation !== this.generation || delivered) return;
      clearTimeout(this.listeningTimer);
      this.generation += 1;
      this.recognition = null;
      try { recognition.abort(); } catch { /* Capture may already have stopped. */ }
      this.setState('idle');
      const messages = {
        'not-allowed': 'Microphone permission was not granted. Allow it in your browser or type instead.',
        'service-not-allowed': 'The browser speech service is unavailable. Your draft is still here.',
        'audio-capture': 'No microphone was found. Connect one or type instead.',
        'network': 'The browser speech service could not connect. Nothing was saved; you can type instead.',
        'no-speech': 'No clear speech was heard. Please try again, or type.',
        'language-not-supported': 'This recognition language is unavailable. Try another language or type.',
      };
      if (event.error !== 'aborted') this.callbacks.onError(event.error, messages[event.error] || 'Voice input stopped. Your draft has not been discarded.');
    };
    recognition.onend = () => {
      if (generation !== this.generation) return;
      clearTimeout(this.listeningTimer);
      this.recognition = null;
      if (this.state === 'listening') this.setState('idle');
    };
    try {
      recognition.start();
      return true;
    } catch {
      this.recognition = null;
      this.callbacks.onError('start-failed', 'Voice input could not start. Please try again or type.');
      return false;
    }
  }

  cancelSpeech() {
    this.speechGeneration += 1;
    clearTimeout(this.speechTimer);
    this.speechTimer = null;
    this.hosted?.cancel();
    this.env.speechSynthesis?.cancel();
    if (this.finishSpeech) this.finishSpeech(false);
    this.finishSpeech = null;
  }

  async speak(text) {
    this.stop();
    if (this.speechMode === 'off') return false;
    const requestedGeneration = this.speechGeneration;
    if (this.speechMode === 'hosted') return this.speakHosted(String(text), requestedGeneration);
    const synthesis = this.env.speechSynthesis;
    const Utterance = this.env.SpeechSynthesisUtterance;
    if (!synthesis || !Utterance) return false;
    let voices = this.voiceOptions();
    if (!voices.length) {
      await new Promise(resolve => setTimeout(resolve, 200));
      voices = this.voiceOptions();
    }
    if (requestedGeneration !== this.speechGeneration) return false;
    if (!voices.length) {
      this.callbacks.onError('voice-unavailable', 'A matching spoken voice is not installed. The response is shown on screen.');
      return false;
    }
    const generation = this.speechGeneration;
    const voice = voices.find(item => item.name === this.browserVoiceName) || voices.find(item => item.lang.toLowerCase() === this.language.toLowerCase()) || voices[0];
    return new Promise(resolve => {
      let settled = false;
      const utterance = new Utterance(String(text));
      utterance.lang = this.language;
      utterance.voice = voice;
      utterance.rate = 0.95;
      const finish = result => {
        if (settled) return;
        if (generation !== this.speechGeneration && result) return;
        settled = true;
        clearTimeout(this.speechTimer);
        this.finishSpeech = null;
        this.setState('idle');
        resolve(result);
      };
      this.finishSpeech = finish;
      utterance.onstart = () => {
        if (generation === this.speechGeneration) this.setState('speaking');
      };
      utterance.onend = () => finish(true);
      utterance.onerror = () => finish(false);
      this.speechTimer = setTimeout(() => { synthesis.cancel(); finish(false); }, 30000);
      synthesis.speak(utterance);
    });
  }

  async speakHosted(text, requestedGeneration) {
    if (!this.hosted || !this.hostedVoice || !this.hostedProvider) {
      this.callbacks.onError('hosted-unavailable', 'Hosted voice is not set up. The response is shown on screen.');
      return false;
    }
    if (requestedGeneration !== this.speechGeneration) return false;
    const generation = this.speechGeneration;
    this.setState('preparing');
    return new Promise(resolve => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        this.finishSpeech = null;
        if (generation === this.speechGeneration) this.setState('idle');
        resolve(result && generation === this.speechGeneration);
      };
      this.finishSpeech = finish;
      this.hosted.speak(text, { language: this.language, voice: this.hostedVoice, provider: this.hostedProvider, onPlaying: () => { if (!settled && generation === this.speechGeneration) this.setState('speaking'); } })
        .then(finish, error => {
          if (!settled && generation === this.speechGeneration) this.callbacks.onError(error?.code || 'hosted-failed', error?.message || 'Hosted voice failed. The response is shown on screen.');
          finish(false);
        });
    });
  }

  destroy() {
    this.stop();
    this.env.speechSynthesis?.removeEventListener('voiceschanged', this.handleVoices);
  }
}
