"""Compatibility facade over the `speech` package.

This module used to hold the only (Sarvam-specific) implementation. Provider wire formats now live in
`speech/adapters/*`, shared policy in `speech/policy.py`, and selection in `speech/registry.py`.
This module keeps the old names so existing callers and tests keep working. It never sees the
notebook ledger and never stores text or audio.
"""
from speech import policy as _policy
from speech.adapters import sarvam as _sarvam
from speech.contracts import TransportError, VoiceError  # noqa: F401  (re-exported)
from speech.policy import (  # noqa: F401  (re-exported)
    DEFAULT_RATE_PER_MINUTE, LOOPBACK_HOSTS, MAX_AUDIO_BYTES, MAX_AUDIO_UPLOAD_BYTES, MAX_BODY_BYTES, MAX_RECORDING_SECONDS,
    MAX_TEXT_CHARS, MAX_TRANSCRIPT_CHARS, MAX_UPSTREAM_BYTES, MIN_AUDIO_UPLOAD_BYTES, PROVIDER_TIMEOUT_SECONDS,
    STT_TIMEOUT_SECONDS, RateLimiter, _NoRedirect, allowed_host_names, request_origin_problem, tls_context, valid_key,
)
from speech.registry import ENV_KEYS, SpeechRouter

PROVIDER = _sarvam.ID
PROVIDER_URL = _sarvam.TTS_URL
STT_URL = _sarvam.STT_URL
ALLOWED_URLS = (PROVIDER_URL, STT_URL)
STT_MODEL = _sarvam.STT_MODEL
STT_MODE = _sarvam.STT_MODE
STT_LANGUAGES = _sarvam.STT_LANGUAGES
KEY_HEADER = _sarvam.KEY_HEADER
MODELS = _sarvam.TTS_MODELS
LANGUAGES = _sarvam.TTS_LANGUAGES
DOCS_URL = _sarvam.VOICES_DOC
CANDIDATES = tuple({"id": v.id, "model": v.model, "speaker": v.id.split("/", 1)[1], "languages": list(v.languages), "label": v.label, "note": v.note} for v in _sarvam.VOICES)
CANDIDATE_BY_ID = {item["id"]: item for item in CANDIDATES}
AUDIO_KINDS = _policy.AUDIO_KINDS
sniff_audio = _policy.sniff_audio
build_multipart = _policy.build_multipart


def urllib_transport(url, headers, body, timeout):
    """Legacy single-provider transport, allow-listed to Sarvam's two endpoints."""
    return _policy.urllib_transport(url, headers, body, timeout, allowed=ALLOWED_URLS)


def parse_env_file(path, max_bytes=16384):
    return _policy.parse_env_file(path, ENV_KEYS, max_bytes)


def load_settings(env_path=None, environ=None):
    return _policy.load_settings(ENV_KEYS, env_path, environ)


class VoiceService(SpeechRouter):
    """Legacy constructor: one Sarvam key serves both directions, as in phase 1."""

    def __init__(self, api_key=None, transport=urllib_transport, rate_limiter=None, timeout=PROVIDER_TIMEOUT_SECONDS):
        settings = {"SARVAM_API_KEY": api_key} if api_key else {}
        super().__init__(settings, transport=transport, rate_limiter=rate_limiter, timeout=timeout)
