// Browser side of the optional hosted-voice proxy (see voice_proxy.py). It sends only a
// short phrase to this app's own origin, plays the returned audio, and keeps nothing.
export class HostedVoiceError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class HostedVoice {
  constructor({ fetchImpl = globalThis.fetch?.bind(globalThis), AudioImpl = globalThis.Audio, urlApi = globalThis.URL, timeoutMs = 20000 } = {}) {
    Object.assign(this, { fetchImpl, AudioImpl, urlApi, timeoutMs });
    this.token = 0;
    this.controller = null;
    this.audio = null;
    this.objectUrl = null;
    this.settle = null;
    this.timer = null;
  }

  async status() {
    try {
      const response = await this.fetchImpl('/api/voice/status', { cache: 'no-store' });
      if (!response.ok) throw new Error('status');
      const data = await response.json();
      if (!data || !Array.isArray(data.candidates)) throw new Error('shape');
      return data;
    } catch {
      return { configured: false, reason: 'Hosted voice could not be reached from this page. The app works without it.', candidates: [], unreachable: true };
    }
  }

  release() {
    clearTimeout(this.timer);
    this.timer = null;
    const audio = this.audio;
    this.audio = null;
    if (audio) {
      audio.onplaying = audio.onended = audio.onerror = null;
      try { audio.pause(); audio.removeAttribute?.('src'); audio.load?.(); } catch { /* Already stopped. */ }
    }
    if (this.objectUrl) { this.urlApi.revokeObjectURL(this.objectUrl); this.objectUrl = null; }
  }

  // Invalidates every pending fetch and playback callback, then frees audio resources.
  cancel() {
    this.token += 1;
    this.controller?.abort();
    this.controller = null;
    this.release();
    const settle = this.settle;
    this.settle = null;
    settle?.(false);
  }

  // `provider` is the id of the provider the voice was chosen for. A reply with no provider id is not sent; the server
  // answers 409 if it has since been switched, and nothing is retried.
  async speak(text, { voice, language, provider = '', onPlaying = () => {} } = {}) {
    this.cancel();
    if (!provider || typeof provider !== 'string') throw new HostedVoiceError('unavailable', 'No hosted voice provider is selected.');
    const token = this.token;
    const controller = new AbortController();
    this.controller = controller;
    this.timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl('/api/voice/synthesize', {
        method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, voice, language, provider }),
      });
      if (token !== this.token) return false;
      if (!response.ok) {
        let message = 'Hosted voice failed. The response is shown on screen.';
        let code = 'hosted-failed';
        try { const body = await response.json(); code = body.error.code; message = body.error.message; } catch { /* Keep the generic message. */ }
        throw new HostedVoiceError(code, message);
      }
      const blob = await response.blob();
      if (token !== this.token) return false;
      if (!/^audio\//.test(blob.type) || !blob.size) throw new HostedVoiceError('bad_audio', 'Hosted voice returned something that is not audio.');
      clearTimeout(this.timer);
      return await new Promise((resolve, reject) => {
        this.objectUrl = this.urlApi.createObjectURL(blob);
        const audio = new this.AudioImpl(this.objectUrl);
        this.audio = audio;
        this.settle = resolve;
        audio.onplaying = () => { if (token === this.token) onPlaying(); };
        audio.onended = () => { if (token !== this.token) return; this.settle = null; this.release(); resolve(true); };
        audio.onerror = () => { if (token !== this.token) return; this.settle = null; this.release(); reject(new HostedVoiceError('playback_failed', 'The audio could not be played.')); };
        Promise.resolve(audio.play()).catch(() => { if (token !== this.token) return; this.settle = null; this.release(); reject(new HostedVoiceError('playback_blocked', 'The browser blocked audio playback.')); });
      });
    } catch (error) {
      if (token !== this.token) return false;
      this.release();
      if (error instanceof HostedVoiceError) throw error;
      throw new HostedVoiceError(error?.name === 'AbortError' ? 'timeout' : 'network', error?.name === 'AbortError' ? 'Hosted voice took too long.' : 'Hosted voice could not be reached.');
    }
  }
}
