"""The one declarative list of speech providers, their config, and the router that uses them.

Everything a provider-aware part of the system needs (env keys, allowed hosts, /status,
disclosures, UI menus) is derived from the adapter descriptors below. There is no second list.
Selection comes from server configuration only:

    HISABOO_STT_PROVIDER=sarvam   HISABOO_TTS_PROVIDER=openai  (bare STT_PROVIDER / TTS_PROVIDER also accepted)    (independent; default sarvam; `none` disables)

The router calls exactly one adapter per request. It never retries on another vendor and never
fans a recording out to several.
"""
import threading

from . import policy
from .adapters import openai as openai_adapter
from .adapters import sarvam as sarvam_adapter
from .contracts import ProviderFailure, SpeechAudio, TransportError, VoiceError

ADAPTERS = (sarvam_adapter.ADAPTER, openai_adapter.ADAPTER)
BY_ID = {adapter.descriptor.id: adapter for adapter in ADAPTERS}
DEFAULT_PROVIDER = "sarvam"
ENV_KEYS = policy.SERVER_ENV_KEYS + tuple(key for adapter in ADAPTERS for key in adapter.descriptor.env_keys)
ALL_URLS = tuple(url for adapter in ADAPTERS for url in adapter.descriptor.allowed_urls)


def default_transport(url, headers, body, timeout):
    return policy.urllib_transport(url, headers, body, timeout, allowed=ALL_URLS)


class BoundTransport:
    """Lets an adapter reach only its own descriptor's fixed URLs, whatever it asks for."""

    def __init__(self, transport, allowed):
        self.transport, self.allowed = transport, tuple(allowed)

    def __call__(self, url, headers, body, timeout):
        if url not in self.allowed:
            raise TransportError("Refusing a non-allowlisted provider URL.")
        return self.transport(url, headers, body, timeout)


def configured_provider(settings, kind):
    """Return (provider_id or None, problem or None) for kind in {'stt','tts'}."""
    wanted = (settings.get(f"HISABOO_{kind.upper()}_PROVIDER") or settings.get(f"{kind.upper()}_PROVIDER") or DEFAULT_PROVIDER).strip().lower()
    if wanted == "none":
        return None, None
    if wanted not in BY_ID:
        return None, f"HISABOO_{kind.upper()}_PROVIDER={wanted!r} is not a supported provider. Use one of: {', '.join(sorted(BY_ID))}, none."
    if getattr(BY_ID[wanted].descriptor, kind) is None:
        return None, f"Provider {wanted!r} does not offer {kind.upper()}."
    return wanted, None


class SpeechRouter:
    def __init__(self, settings=None, transport=default_transport, rate_limiter=None, timeout=policy.PROVIDER_TIMEOUT_SECONDS):
        settings = settings or {}
        self._keys = {}
        self._key_present = {}
        for adapter in ADAPTERS:
            for env in adapter.descriptor.env_keys:
                value = settings.get(env)
                self._key_present[adapter.descriptor.id] = bool(value)
                self._keys[adapter.descriptor.id] = value if policy.valid_key(value or "") else None
        self.active = {}
        self.problems = {}
        for kind in ("stt", "tts"):
            self.active[kind], problem = configured_provider(settings, kind)
            if problem:
                self.problems[kind] = problem
        self.transport = transport
        self.limiter = rate_limiter or policy.RateLimiter(int(settings.get("HISABOO_VOICE_RPM") or policy.DEFAULT_RATE_PER_MINUTE))
        self.stt_limiter = policy.RateLimiter(self.limiter.per_minute)
        self.timeout = timeout
        self.slots = threading.BoundedSemaphore(policy.MAX_CONCURRENT_UPSTREAM)

    # ---- configuration view
    def is_configured(self, provider_id):
        return self._keys.get(provider_id) is not None

    def reason(self, provider_id):
        adapter = BY_ID[provider_id]
        if self.is_configured(provider_id):
            return None
        env = adapter.descriptor.env_keys[0]
        if self._key_present.get(provider_id):
            return f"{env} is set but does not look like a valid key."
        return f"Hosted voice from {adapter.descriptor.label} is not configured on this server. The app works without it."

    @property
    def configured(self):  # legacy: the active spoken-reply provider is usable
        return self.active.get("tts") is not None and self.is_configured(self.active["tts"])

    @property
    def stt_configured(self):
        return self.active.get("stt") is not None and self.is_configured(self.active["stt"])

    def _capability(self, adapter, kind):
        d = adapter.descriptor
        caps = getattr(d, kind)
        if caps is None:
            return None
        provider_id = d.id
        configured = self.is_configured(provider_id)
        active = self.active.get(kind) == provider_id
        entry = {
            "id": provider_id, "label": d.label, "kind": kind, "active": active, "configured": configured,
            "reason": self.reason(provider_id), "verification": d.verification, "docs": d.docs,
            "deprecation": (d.deprecation or {}).get(kind), "notes": list(d.notes),
            "privacy": {"operator": d.privacy.operator, "sends": d.privacy.sends, "stores": d.privacy.stores, "disclosure": d.privacy.disclosure},
            "languages": list(caps.languages),
        }
        if kind == "stt":
            entry.update({"model": caps.model, "mode": caps.mode, "formats": list(caps.formats), "maxSeconds": caps.max_seconds, "maxBytes": caps.max_bytes, "storesAudio": False})
        else:
            entry.update({"maxChars": caps.max_chars, "output": caps.output, "storesText": False,
                          "voices": [{"id": v.id, "label": v.label, "languages": list(v.languages), "note": v.note, "model": v.model, "sample": v.sample} for v in caps.voices] if configured else []})
        return entry

    def status(self):
        view = {}
        for kind in ("stt", "tts"):
            providers = [self._capability(adapter, kind) for adapter in ADAPTERS if getattr(adapter.descriptor, kind)]
            view[kind] = {"active": self.active.get(kind), "problem": self.problems.get(kind), "providers": providers}
        active_tts = next((p for p in view["tts"]["providers"] if p["active"]), None)
        active_stt = next((p for p in view["stt"]["providers"] if p["active"]), None)
        tts_ok = bool(active_tts and active_tts["configured"])
        stt_ok = bool(active_stt and active_stt["configured"])
        reason = None if tts_ok else (self.problems.get("tts") or (active_tts and active_tts["reason"]) or "Spoken replies are disabled by server configuration.")
        stt_reason = None if stt_ok else (self.problems.get("stt") or (active_stt and active_stt["reason"]) or "Hosted transcription is disabled by server configuration.")
        status = {
            # legacy fields: a view of the active spoken-reply provider
            "provider": view["tts"]["active"], "configured": tts_ok, "reason": reason,
            "models": sorted({v["model"] for v in active_tts["voices"] if v["model"]}) if tts_ok else [],
            "languages": active_tts["languages"] if active_tts else [],
            "candidates": active_tts["voices"] if tts_ok else [],
            "limits": {"maxTextChars": policy.MAX_TEXT_CHARS, "requestsPerMinute": self.limiter.per_minute},
            "voicesPage": active_tts["docs"] if active_tts else "", "storesText": False,
            "transcription": {
                "configured": stt_ok, "provider": view["stt"]["active"], "reason": stt_reason,
                "model": active_stt["model"] if active_stt else "", "mode": active_stt["mode"] if active_stt else "",
                "languages": active_stt["languages"] if active_stt else [], "formats": active_stt["formats"] if active_stt else [],
                "maxSeconds": policy.MAX_RECORDING_SECONDS, "maxBytes": policy.MAX_AUDIO_UPLOAD_BYTES, "storesAudio": False,
            },
            "stt": view["stt"], "tts": view["tts"],
        }
        return status

    # ---- request handling
    def _resolve(self, kind, requested):
        """The only provider selection logic: configuration decides, the request is validated."""
        if requested is not None:
            if not isinstance(requested, str) or requested not in BY_ID:
                raise VoiceError(400, "unsupported_provider", "Unknown speech provider.")
        if self.problems.get(kind):
            raise VoiceError(503, "provider_unsupported", self.problems[kind])
        active = self.active.get(kind)
        if active is None:
            raise VoiceError(503, "voice_not_configured", "Hosted transcription is disabled on this server." if kind == "stt" else "Hosted voice is disabled on this server.")
        if requested is not None and requested != active:
            raise VoiceError(409, "provider_not_active", "This server uses a different speech provider now. Reload the page; nothing was sent.")
        if not self.is_configured(active):
            raise VoiceError(503, "voice_not_configured", "Hosted transcription is not configured on this server." if kind == "stt" else "Hosted voice is not configured on this server.")
        return BY_ID[active]

    def _bound(self, adapter):
        return BoundTransport(self.transport, adapter.descriptor.allowed_urls)

    def _call(self, fn, what):
        if not self.slots.acquire(blocking=False):
            raise VoiceError(429, "busy", "Voice is busy. Try again in a moment.", retry_after=2)
        try:
            return fn()
        except TransportError as error:
            raise policy.failure_to_error(policy.transport_failure(error), what) from None
        except ProviderFailure as failure:
            raise policy.failure_to_error(failure, what) from None
        finally:
            self.slots.release()

    def transcribe(self, declared_type, data, language="hi-IN", client="local", provider=None):
        """Return a dict with the transcript. Neither the audio nor the text is stored."""
        adapter = self._resolve("stt", provider)
        caps = adapter.descriptor.stt
        container, language = policy.check_upload(declared_type, data, language, caps.languages, caps.max_bytes)
        self.stt_limiter.check(client)
        from .contracts import AudioClip
        timeout = max(self.timeout, policy.STT_TIMEOUT_SECONDS) if self.timeout >= policy.PROVIDER_TIMEOUT_SECONDS else self.timeout
        key = self._keys[adapter.descriptor.id]
        result = self._call(lambda: adapter.transcribe(AudioClip(data, container), language, key, self._bound(adapter), timeout), "transcription")
        return {"transcript": result.text, "language": result.language, "model": result.model, "provider": result.provider}

    def validate(self, adapter, payload):
        if not isinstance(payload, dict) or set(payload) - {"text", "voice", "language", "pace", "provider"}:
            raise VoiceError(400, "invalid_request", "Send only text, voice, language and optional pace.")
        text = payload.get("text")
        if not isinstance(text, str) or not text.strip():
            raise VoiceError(400, "invalid_request", "Text is required.")
        text = text.strip()
        if len(text) > policy.MAX_TEXT_CHARS:
            raise VoiceError(413, "text_too_long", f"Text is limited to {policy.MAX_TEXT_CHARS} characters.")
        if any(ord(char) < 32 and char not in "\n\t" for char in text):
            raise VoiceError(400, "invalid_request", "Text contains control characters.")
        voice = adapter.voice(payload.get("voice"))
        if not voice:
            raise VoiceError(400, "unsupported_voice", "Choose a voice from /api/voice/status.")
        language = payload.get("language")
        if language not in voice.languages:
            raise VoiceError(400, "unsupported_language", "That voice does not offer the requested language.")
        pace = payload.get("pace", 1.0)
        if isinstance(pace, bool) or not isinstance(pace, (int, float)) or not 0.7 <= pace <= 1.3:
            raise VoiceError(400, "invalid_request", "Pace must be a number from 0.7 to 1.3.")
        return text, voice, language, float(pace)

    def synthesize(self, payload, client="local"):
        """Return (content_type, audio_bytes). Nothing is stored."""
        provider = payload.get("provider") if isinstance(payload, dict) else None
        adapter = self._resolve("tts", provider)
        text, voice, language, pace = self.validate(adapter, payload)
        self.limiter.check(client)
        key = self._keys[adapter.descriptor.id]
        audio = self._call(lambda: adapter.synthesize(text, voice, language, pace, key, self._bound(adapter), self.timeout), "voice")
        assert isinstance(audio, SpeechAudio)
        return audio.content_type, audio.data
