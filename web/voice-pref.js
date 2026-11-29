// The one place a chosen hosted voice is remembered, shared by the wage notebook and the business book.
// A voice id belongs to ONE provider, so the choice is stored per provider (`<base>:<providerId>`) and is only ever
// offered back to that provider. It holds a voice id and nothing else: never ledger data, never a key.
export const VOICE_PREF_BASE = 'hisaboo-hosted-voice-v1';
// Phase 1 had a single Sarvam voice and stored it under the bare base key. That value is only ever Sarvam's.
export const LEGACY_VOICE_PROVIDER = 'sarvam';

const scopedKey = providerId => `${VOICE_PREF_BASE}:${providerId}`;
const attempt = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

// Returns the remembered voice id for this provider, or ''. `voices` are that provider's current voices; a stored id
// the provider does not offer is ignored (and left alone). The legacy unscoped value is migrated once, and only for the
// provider it belonged to, when that provider actually lists it.
export function loadVoicePref(storage, providerId, voices = []) {
  if (!storage || !providerId) return '';
  const offered = id => voices.some(voice => voice.id === id);
  const legacy = attempt(() => storage.getItem(VOICE_PREF_BASE), null);
  if (legacy !== null && providerId === LEGACY_VOICE_PROVIDER && offered(legacy)) {
    attempt(() => {
      if (storage.getItem(scopedKey(providerId)) === null) storage.setItem(scopedKey(providerId), legacy);
      storage.removeItem(VOICE_PREF_BASE);
    });
  }
  const saved = attempt(() => storage.getItem(scopedKey(providerId)), null);
  return saved && offered(saved) ? saved : '';
}

export function saveVoicePref(storage, providerId, voiceId) {
  if (!storage || !providerId || !voiceId) return false;
  return attempt(() => { storage.setItem(scopedKey(providerId), voiceId); return true; }, false);
}
