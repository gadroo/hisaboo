#!/usr/bin/env python3
"""Serve the static hisaboo app and, optionally, the hosted-voice proxy.

The notebook stays in the browser. This server never receives ledger records;
only the optional voice routes accept a short phrase to speak or a short recording to transcribe,
forward it once to the provider and keep nothing.
"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from speech import policy
from speech.contracts import VoiceError
from speech.registry import ENV_KEYS, SpeechRouter

LOOPBACK_BINDS = {"127.0.0.1", "localhost", "::1"}


class AppHandler(SimpleHTTPRequestHandler):
    timeout = 30  # a stalled client cannot hold a worker thread forever
    voice = SpeechRouter()
    allowed_hosts = policy.LOOPBACK_HOSTS
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm", ".gz": "application/octet-stream", ".wav": "audio/wav"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "microphone=(self)")
        self.send_header("Content-Security-Policy", "default-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        super().end_headers()

    def log_message(self, format, *args):
        # Log method, path and status only: never query strings, bodies, or headers.
        self.log_request_line = f"{self.command} {urlsplit(self.path).path}"
        super().log_message("%s", f"{self.log_request_line} -> {args[1] if len(args) > 1 else ''}")

    def list_directory(self, path):
        self.send_error(404, "Not found")
        return None

    # ---- JSON helpers
    def send_json(self, status, payload, extra=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_voice_error(self, error):
        extra = {"Retry-After": str(error.retry_after)} if error.retry_after else None
        self.send_json(error.status, {"error": {"code": error.code, "message": error.message}}, extra)

    def guard(self):
        problem = policy.request_origin_problem(self.command, self.headers, self.allowed_hosts)
        if problem:
            self.send_voice_error(VoiceError(403, problem, "This request is not allowed from here."))
            return False
        return True

    # ---- routes
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/voice/status":
            if self.guard():
                self.send_json(200, self.voice.status())
            return
        if path.startswith("/api/"):
            self.send_voice_error(VoiceError(404, "not_found", "Not found."))
            return
        super().do_GET()

    def read_body(self, limit):
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise VoiceError(411, "length_required", "Content-Length is required.") from None
        if length < 0 or length > limit:
            raise VoiceError(413, "body_too_large", "Request body is too large.")
        data = self.rfile.read(length)
        if len(data) != length:
            raise VoiceError(400, "incomplete_body", "The upload was cut short.")
        return data

    def content_type(self):
        return (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()

    def do_POST(self):
        parts = urlsplit(self.path)
        if parts.path not in ("/api/voice/synthesize", "/api/voice/transcribe"):
            self.send_voice_error(VoiceError(404, "not_found", "Not found."))
            return
        if not self.guard():
            return
        try:
            client = self.client_address[0]
            if parts.path == "/api/voice/transcribe":
                query = parse_qs(parts.query)
                language = (query.get("language") or ["hi-IN"])[0]
                provider = (query.get("provider") or [None])[0]  # validated against server config, never a routing choice
                data = self.read_body(policy.MAX_AUDIO_UPLOAD_BYTES)
                result = self.voice.transcribe(self.headers.get("Content-Type"), data, language, client=client, provider=provider)
                self.send_json(200, result, {"Cache-Control": "no-store"})
                return
            if self.content_type() != "application/json":
                raise VoiceError(415, "unsupported_media_type", "Send application/json.")
            raw = self.read_body(policy.MAX_BODY_BYTES)
            try:
                payload = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                raise VoiceError(400, "invalid_json", "Body must be valid JSON.") from None
            content_type, audio = self.voice.synthesize(payload, client=client)
        except VoiceError as error:
            self.send_voice_error(error)
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)

    def do_PUT(self):
        self.send_voice_error(VoiceError(405, "method_not_allowed", "Method not allowed."))

    do_DELETE = do_PATCH = do_PUT


def make_server(host, port, root, voice=None, allowed_hosts=None):
    handler = type("BoundHandler", (AppHandler,), {
        "voice": voice or SpeechRouter(),
        "allowed_hosts": allowed_hosts or policy.LOOPBACK_HOSTS,
    })
    return ThreadingHTTPServer((host, port), partial(handler, directory=str(root)))


def main():
    here = Path(__file__).resolve().parent
    settings = policy.load_settings(ENV_KEYS, here / ".env")
    host = settings.get("HOST", "127.0.0.1")
    port = int(settings.get("PORT", "8040"))
    limiter = policy.RateLimiter(int(settings.get("HISABOO_VOICE_RPM", policy.DEFAULT_RATE_PER_MINUTE)))
    voice = SpeechRouter(settings, rate_limiter=limiter)
    server = make_server(host, port, here / "web", voice, policy.allowed_host_names(settings))
    print(f"hisaboo ready at http://{host}:{port}", flush=True)
    for kind in ("stt", "tts"):
        active = voice.active.get(kind)
        if voice.problems.get(kind):
            print(f"speech {kind}: {voice.problems[kind]}", flush=True)
        elif active is None:
            print(f"speech {kind}: disabled by configuration", flush=True)
        else:
            print(f"speech {kind}: {active} " + ("configured (key loaded, not shown)" if voice.is_configured(active) else "not configured (optional)"), flush=True)
    paid = any(voice.is_configured(voice.active[kind]) for kind in ("stt", "tts") if voice.active.get(kind))
    if paid and host not in LOOPBACK_BINDS:
        print("WARNING: a paid voice key is loaded on a non-loopback bind. Keep the published port on loopback; an unauthenticated public voice proxy is not approved.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
