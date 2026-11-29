"""Normalised data and errors shared by every speech adapter.

Application code, the HTTP layer and the browser only ever see these shapes. Vendor field
names, model ids, auth headers and wire formats live in `speech/adapters/*`.
"""
from dataclasses import dataclass, field


class VoiceError(Exception):
    """A sanitised, user-presentable failure with an HTTP status."""

    def __init__(self, status, code, message, retry_after=None):
        super().__init__(message)
        self.status, self.code, self.message, self.retry_after = status, code, message, retry_after


class TransportError(Exception):
    """Network failure or timeout reaching a provider (carries only an exception class name)."""


class ProviderFailure(Exception):
    """An adapter-level failure classified without vendor detail. `kind` is one of KINDS."""

    KINDS = ("auth", "quota", "rate_limited", "rejected", "upstream", "bad_response", "timeout", "tls", "unreachable")

    def __init__(self, kind, detail=""):
        assert kind in self.KINDS, kind
        super().__init__(kind)
        self.kind = kind
        self.detail = detail  # never shown to a client


@dataclass(frozen=True)
class AudioClip:
    data: bytes
    container: str  # webm | ogg | mp4 | wav (verified against the bytes by policy.check_upload)


@dataclass(frozen=True)
class Transcript:
    text: str
    language: "str | None"  # BCP-47 like hi-IN when the provider reported one in that shape
    provider: str
    model: str


@dataclass(frozen=True)
class SpeechAudio:
    data: bytes
    content_type: str
    provider: str


@dataclass(frozen=True)
class Voice:
    id: str  # opaque and scoped to its provider
    label: str
    languages: tuple
    note: str = ""
    model: str = ""
    sample: "str | None" = None  # same-origin path of a pre-generated example, if one exists


@dataclass(frozen=True)
class Privacy:
    operator: str  # who receives the data, e.g. "Sarvam AI"
    sends: str
    stores: str  # what hisaboo stores (nothing); provider-side retention is not controlled by hisaboo
    disclosure: str


@dataclass(frozen=True)
class SttCaps:
    model: str
    languages: tuple
    formats: tuple
    max_bytes: int
    max_seconds: int
    mode: str = "transcribe"


@dataclass(frozen=True)
class TtsCaps:
    languages: tuple
    voices: tuple
    max_chars: int
    output: str = "audio/wav"


@dataclass(frozen=True)
class Descriptor:
    """Everything the rest of the system may know about an adapter, declaratively."""

    id: str
    label: str
    env_keys: tuple
    urls: dict  # {"stt": url, "tts": url} fixed endpoints: the only hosts this adapter may call
    privacy: Privacy
    verification: str  # e.g. "live-verified-phase1" | "contract-stub"
    docs: str = ""
    deprecation: "dict | None" = None
    stt: "SttCaps | None" = None
    tts: "TtsCaps | None" = None
    notes: tuple = field(default_factory=tuple)

    @property
    def allowed_urls(self):
        return tuple(self.urls.values())
