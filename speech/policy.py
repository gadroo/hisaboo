"""Provider-neutral policy: bounds, origin checks, rate limits, TLS transport, upload checks.

Nothing here names a vendor. Adapters never open sockets themselves; they get a transport
that is bound to their own descriptor's fixed URLs (see registry.BoundTransport).
"""
from collections import deque
import os
import re
import ssl
import threading
import time
import urllib.error
import urllib.request

from .contracts import ProviderFailure, TransportError, VoiceError

MAX_BODY_BYTES = 4096
MAX_TEXT_CHARS = 600  # short readbacks only
MAX_UPSTREAM_BYTES = 12 * 1024 * 1024
MAX_AUDIO_UPLOAD_BYTES = 2 * 1024 * 1024
MIN_AUDIO_UPLOAD_BYTES = 256
MAX_RECORDING_SECONDS = 25
MAX_TRANSCRIPT_CHARS = 2000
MAX_AUDIO_BYTES = 8 * 1024 * 1024
PROVIDER_TIMEOUT_SECONDS = 12.0
STT_TIMEOUT_SECONDS = 25.0
DEFAULT_RATE_PER_MINUTE = 12
MAX_CONCURRENT_UPSTREAM = 2
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "[::1]", "::1"}
SERVER_ENV_KEYS = ("HOST", "PORT", "HISABOO_ALLOWED_HOSTS", "HISABOO_VOICE_RPM", "HISABOO_STT_PROVIDER", "HISABOO_TTS_PROVIDER", "STT_PROVIDER", "TTS_PROVIDER")


# ---------------------------------------------------------------- configuration
def parse_env_file(path, allowed_keys, max_bytes=16384):
    """Read KEY=VALUE lines for allowed keys only. Never executes or expands anything."""
    values = {}
    try:
        if os.path.getsize(path) > max_bytes:
            return values
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except (OSError, UnicodeDecodeError):
        return values
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, separator, value = line.partition("=")
        key = key.strip()
        if not separator or key not in allowed_keys:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        else:
            value = re.split(r"\s+#", value, maxsplit=1)[0].strip()
        values[key] = value
    return values


def load_settings(allowed_keys, env_path=None, environ=None):
    """Environment variables win over the optional .env file; empty values count as unset."""
    environ = os.environ if environ is None else environ
    merged = parse_env_file(env_path, allowed_keys) if env_path else {}
    for key in allowed_keys:
        if environ.get(key):
            merged[key] = environ[key]
    return {key: value for key, value in merged.items() if value}


def valid_key(value):
    return bool(value) and 8 <= len(value) <= 256 and re.fullmatch(r"[\x21-\x7e]+", value) is not None


def allowed_host_names(settings):
    extra = {item.strip().lower() for item in settings.get("HISABOO_ALLOWED_HOSTS", "").split(",") if item.strip()}
    return LOOPBACK_HOSTS | extra


# ---------------------------------------------------------------- guards
class RateLimiter:
    """Bounded sliding window, per client and overall. Memory is capped."""

    def __init__(self, per_minute=DEFAULT_RATE_PER_MINUTE, window=60.0, clock=time.monotonic, max_clients=256):
        self.per_minute, self.window, self.clock, self.max_clients = per_minute, window, clock, max_clients
        self.hits = {}
        self.total = deque()
        self.lock = threading.Lock()

    def check(self, client):
        now = self.clock()
        with self.lock:
            while self.total and now - self.total[0] > self.window:
                self.total.popleft()
            queue = self.hits.setdefault(client, deque())
            while queue and now - queue[0] > self.window:
                queue.popleft()
            if len(self.hits) > self.max_clients:
                for name in [name for name, items in self.hits.items() if not items and name != client]:
                    del self.hits[name]
            if len(queue) >= self.per_minute or len(self.total) >= self.per_minute * 4:
                oldest = queue[0] if queue else self.total[0]
                raise VoiceError(429, "rate_limited", "Too many voice requests. Wait a moment and try again.", retry_after=max(1, int(self.window - (now - oldest)) + 1))
            queue.append(now)
            self.total.append(now)


def request_origin_problem(command, headers, allowed_hosts):
    """Return a short reason string if a browser request is not clearly same-origin."""
    host = (headers.get("Host") or "").strip().lower()
    hostname = host[:host.index("]") + 1] if host.startswith("[") and "]" in host else host.split(":")[0]
    if hostname not in allowed_hosts:
        return "host_not_allowed"
    fetch_site = headers.get("Sec-Fetch-Site")
    if fetch_site and fetch_site != "same-origin":
        return "cross_site"
    origin = headers.get("Origin")
    if origin:
        if origin.lower() not in (f"http://{host}", f"https://{host}"):
            return "cross_origin"
    elif command == "POST":
        return "origin_required"
    return None


# ---------------------------------------------------------------- transport
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # never follow a redirect with a key attached


SYSTEM_CA_BUNDLES = ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/opt/homebrew/etc/openssl@3/cert.pem")


def tls_context():
    """Verifying TLS context; falls back to the OS CA bundle, never disables verification."""
    context = ssl.create_default_context()
    if context.cert_store_stats().get("x509_ca", 0) == 0:
        for bundle in SYSTEM_CA_BUNDLES:
            if os.path.exists(bundle):
                context.load_verify_locations(cafile=bundle)
                break
    return context


def urllib_transport(url, headers, body, timeout, allowed=()):
    """Default transport: one POST to an allow-listed https URL, no redirects, bounded read."""
    if url not in allowed or not url.startswith("https://"):
        raise TransportError("Refusing a non-allowlisted provider URL.")
    opener = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=tls_context()))
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read(MAX_UPSTREAM_BYTES + 1)
    except urllib.error.HTTPError as error:
        try:
            return error.code, error.read(1024)
        finally:
            error.close()
    except urllib.error.URLError as error:
        reason = error.reason
        raise TransportError("TimeoutError" if isinstance(reason, TimeoutError) else "TLSError" if isinstance(reason, ssl.SSLError) else "URLError") from None
    except (TimeoutError, OSError) as error:
        raise TransportError(type(error).__name__) from None


# ---------------------------------------------------------------- error mapping (one place)
FAILURE_RESPONSES = {
    "auth": (502, "provider_auth_failed", "The voice provider rejected the server's key."),
    "quota": (502, "provider_quota", "The voice provider reports no remaining credits."),
    "rate_limited": (429, "provider_rate_limited", "The voice provider is rate limiting. Try again later."),
    "rejected": (502, "provider_rejected_audio", "The provider could not use that request. Try again, or type instead."),
    "upstream": (502, "upstream_error", "The voice provider returned an error."),
    "timeout": (504, "upstream_timeout", "The voice provider took too long."),
    "tls": (502, "upstream_tls", "This server could not verify the voice provider's certificate. Check the server's CA certificates."),
    "unreachable": (502, "upstream_unreachable", "The voice provider could not be reached."),
}


def failure_to_error(failure, what):
    """Map an adapter ProviderFailure to a sanitised VoiceError. No vendor detail passes through."""
    if failure.kind == "bad_response":
        code = "bad_transcript" if what == "transcription" else "bad_audio"
        message = "The provider response was not a usable transcript." if what == "transcription" else "The provider response was not usable audio."
        return VoiceError(502, code, message)
    status, code, message = FAILURE_RESPONSES[failure.kind]
    if failure.kind == "upstream":
        message = f"The voice provider returned an error ({what})."
    return VoiceError(status, code, message, retry_after=5 if failure.kind == "rate_limited" else None)


def classify_status(status):
    """HTTP status from any provider → ProviderFailure (or None when 200)."""
    if status == 200:
        return None
    if status in (401, 403):
        return ProviderFailure("auth", status)
    if status == 429:
        return ProviderFailure("rate_limited", status)
    if status == 402:
        return ProviderFailure("quota", status)
    if status in (400, 413, 415, 422):
        return ProviderFailure("rejected", status)
    return ProviderFailure("upstream", status)


def transport_failure(error):
    text = str(error)
    kind = "timeout" if "Timeout" in text else "tls" if "TLS" in text else "unreachable"
    return ProviderFailure(kind, text)


# ---------------------------------------------------------------- uploads
AUDIO_KINDS = (("webm", "audio/webm"), ("ogg", "audio/ogg"), ("mp4", "audio/mp4"), ("wav", "audio/wav"))
_DECLARED = {"audio/webm": "webm", "video/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "mp4", "audio/x-m4a": "mp4", "audio/m4a": "mp4", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav"}


def sniff_audio(data):
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if data[:4] == b"OggS":
        return "ogg"
    if data[4:8] == b"ftyp":
        return "mp4"
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    return None


def build_multipart(fields, filename, content_type, data):
    """fields: iterable of (name, value). Repeated names are allowed (e.g. languages[])."""
    boundary = "hisaboo" + os.urandom(12).hex()
    items = fields.items() if hasattr(fields, "items") else fields
    parts = []
    for name, value in items:
        if re.search(r'["\r\n]', name) or re.search(r"[\r\n]", str(value)):
            raise ValueError("unsafe multipart field")
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode("utf-8"))
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: {content_type}\r\n\r\n'.encode("utf-8"))
    parts.append(data)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return f"multipart/form-data; boundary={boundary}", b"".join(parts)


def check_upload(declared_type, data, language, languages, max_bytes=MAX_AUDIO_UPLOAD_BYTES):
    """Validate a browser recording before any provider call. Returns (container, language)."""
    if language not in languages:
        raise VoiceError(400, "unsupported_language", "Choose Hindi, English or automatic detection." if "unknown" in languages else "That language is not offered by the active provider.")
    kind = _DECLARED.get((declared_type or "").split(";")[0].strip().lower())
    if not kind:
        raise VoiceError(415, "unsupported_media_type", "Send audio/webm, audio/ogg, audio/mp4 or audio/wav.")
    if len(data) < MIN_AUDIO_UPLOAD_BYTES:
        raise VoiceError(400, "empty_audio", "The recording was empty or too short. Nothing was sent to the provider.")
    if len(data) > max_bytes:
        raise VoiceError(413, "audio_too_large", "The recording is too large.")
    if sniff_audio(data) != kind:
        raise VoiceError(415, "audio_mismatch", "The file contents do not match the declared audio type.")
    return kind, language


def clean_transcript(text):
    return "".join(char for char in text if char in "\n\t" or ord(char) >= 32).strip()[:MAX_TRANSCRIPT_CHARS]


LANGUAGE_TAG = re.compile(r"[a-z]{2,3}-[A-Z]{2}")


def is_wav(audio):
    return len(audio) >= 45 and audio[:4] == b"RIFF" and audio[8:12] == b"WAVE"
