"""Offline tests for the optional voice proxy.

SIMULATED TRANSPORT: the keyed paths run against a local provider stub that mimics the
documented Sarvam REST contract (JSON with base64 `audios`). Nothing here reaches the
real provider, spends credits, or proves what the hosted voice sounds like.
"""
import base64
import http.client
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import struct
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import run  # noqa: E402
import voice_proxy  # noqa: E402
from voice_proxy import RateLimiter, TransportError, VoiceError, VoiceService  # noqa: E402

KEY = "test-key-0123456789"


def wav_bytes(samples=2205, rate=22050):
    data = b"\x00\x00" * samples
    header = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16) + b"data" + struct.pack("<I", len(data))
    return header + data


class ProviderStub:
    """A local HTTP server shaped like the documented provider endpoint."""

    def __init__(self):
        self.requests = []
        self.mode = "ok"
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                if self.path == "/speech-to-text":
                    stub.requests.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "multipart": body})
                    status, payload = {
                        "ok": (200, {"request_id": "r2", "transcript": "Ramesh ke yahan 3 din kaam kiya, 700 roz.", "language_code": "hi-IN", "language_probability": 0.9}),
                        "auth": (403, {"error": {"message": "secret-detail-from-provider"}}),
                        "quota": (402, {}), "limited": (429, {}), "broken": (500, {"error": "boom"}), "badaudio": (400, {"error": {"message": "secret-detail-from-provider"}}),
                        "badjson": (200, None), "notext": (200, {"transcript": 5}),
                        "dirty": (200, {"transcript": "a\x00b\x07c " + "x" * 3000, "language_code": "<script>"}),
                    }[stub.mode]
                    raw = b"<html>nope" if payload is None else json.dumps(payload).encode()
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                stub.requests.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "json": json.loads(body)})
                status, payload = {
                    "ok": (200, {"request_id": "r1", "audios": [base64.b64encode(wav_bytes()).decode()]}),
                    "auth": (403, {"error": {"message": "secret-detail-from-provider"}}),
                    "quota": (402, {}), "limited": (429, {}), "broken": (500, {"error": "boom"}),
                    "notwav": (200, {"audios": [base64.b64encode(b"not audio at all, just text" * 4).decode()]}),
                    "badjson": (200, None),
                    "huge": (200, {"audios": ["A" * 100]}),
                }[stub.mode]
                raw = b"<html>nope" if payload is None else json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def transport(self, url, headers, body, timeout):
        assert url in voice_proxy.ALLOWED_URLS, "service must only target the fixed provider URLs"
        import urllib.request
        route = "/speech-to-text" if url == voice_proxy.STT_URL else "/text-to-speech"
        request = urllib.request.Request(f"http://127.0.0.1:{self.server.server_port}{route}", data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=3) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class LiveApp:
    def __init__(self, voice, allowed_hosts=None):
        self.server = run.make_server("127.0.0.1", 0, ROOT / "web", voice, allowed_hosts)
        self.voice = voice
        self.port = self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def request(self, method, path, body=None, headers=None, origin="same"):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = dict(headers or {})
        if origin == "same":
            headers.setdefault("Origin", f"http://127.0.0.1:{self.port}")
        elif origin:
            headers["Origin"] = origin
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body).encode()
            headers.setdefault("Content-Type", "application/json")
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        data = response.read()
        result = (response.status, dict(response.getheaders()), data)
        connection.close()
        return result

    def close(self):
        self.server.shutdown()
        self.server.server_close()


GOOD = {"text": "नमस्ते, यह जाँच है।", "voice": "bulbul:v4-flash/aparna_hi_customer", "language": "hi-IN"}


class KeylessServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = LiveApp(VoiceService(None))

    @classmethod
    def tearDownClass(cls):
        cls.app.close()

    def test_main_screen_and_assets_need_no_key(self):
        status, headers, body = self.app.request("GET", "/", origin=None)
        self.assertEqual(status, 200)
        self.assertIn(b"hisaboo", body)
        self.assertIn("default-src 'self'", headers["Content-Security-Policy"])

    def test_status_says_not_configured_and_lists_allowlisted_candidates(self):
        status, _, body = self.app.request("GET", "/api/voice/status", origin=None)
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertFalse(data["configured"])
        self.assertIn("not configured", data["reason"])
        self.assertTrue(all(item["id"] in voice_proxy.CANDIDATE_BY_ID for item in data["candidates"]))
        self.assertNotIn("key", json.dumps(data).lower().replace("storestext", ""))

    def test_synthesize_without_key_is_a_clear_503_never_audio(self):
        status, headers, body = self.app.request("POST", "/api/voice/synthesize", GOOD)
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(body)["error"]["code"], "voice_not_configured")
        self.assertNotIn("audio", headers.get("Content-Type", ""))

    def test_unknown_api_paths_and_methods_are_refused(self):
        self.assertEqual(self.app.request("GET", "/api/other", origin=None)[0], 404)
        self.assertEqual(self.app.request("POST", "/api/voice/status", {})[0], 404)
        self.assertEqual(self.app.request("PUT", "/api/voice/synthesize", {})[0], 405)

    def test_project_files_are_not_served(self):
        for path in ("/.env", "/../run.py", "/voice_proxy.py", "/../.env.example"):
            self.assertEqual(self.app.request("GET", path, origin=None)[0], 404, path)


class KeyedServerWithStub(unittest.TestCase):
    rate = 5

    def setUp(self):
        self.stub = ProviderStub()
        self.app = LiveApp(VoiceService(KEY, transport=self.stub.transport, rate_limiter=RateLimiter(self.rate)))

    def tearDown(self):
        self.app.close()
        self.stub.close()

    def test_status_reports_configured_without_leaking_the_key(self):
        status, _, body = self.app.request("GET", "/api/voice/status", origin=None)
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["configured"])
        self.assertNotIn(KEY.encode(), body)

    def test_synthesis_returns_valid_wav_and_sends_documented_request(self):
        status, headers, body = self.app.request("POST", "/api/voice/synthesize", GOOD)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "audio/wav")
        self.assertEqual(body, wav_bytes())
        self.assertEqual(body[:4], b"RIFF")
        self.assertNotIn(KEY.encode(), body)
        sent = self.stub.requests[0]
        self.assertEqual(sent["headers"]["api-subscription-key"], KEY)
        self.assertEqual(sent["json"]["model"], "bulbul:v4-flash")
        self.assertEqual(sent["json"]["speaker"], "aparna_hi_customer")
        self.assertEqual(sent["json"]["language_code"], "hi-IN")
        self.assertEqual(sent["json"]["output_audio_codec"], "wav")

    def test_same_origin_is_enforced(self):
        self.assertEqual(self.app.request("POST", "/api/voice/synthesize", GOOD, origin="https://evil.example")[0], 403)
        self.assertEqual(self.app.request("POST", "/api/voice/synthesize", GOOD, origin=None)[0], 403)
        self.assertEqual(self.app.request("POST", "/api/voice/synthesize", GOOD, headers={"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.app.request("GET", "/api/voice/status", origin="https://evil.example")[0], 403)
        self.assertEqual(self.stub.requests, [])

    def test_dns_rebinding_host_is_refused(self):
        status, _, _ = self.app.request("POST", "/api/voice/synthesize", GOOD, headers={"Host": "attacker.example"}, origin="http://attacker.example")
        self.assertEqual(status, 403)
        self.assertEqual(self.stub.requests, [])

    def test_body_and_field_validation(self):
        post = lambda body, **kw: self.app.request("POST", "/api/voice/synthesize", body, **kw)
        self.assertEqual(post({**GOOD, "text": "x" * 601})[0], 413)
        self.assertEqual(post({**GOOD, "text": "   "})[0], 400)
        self.assertEqual(post({**GOOD, "voice": "bulbul:v4-flash/not-listed"})[0], 400)
        self.assertEqual(post({**GOOD, "voice": "../../etc"})[0], 400)
        self.assertEqual(post({**GOOD, "language": "ta-IN"})[0], 400)
        self.assertEqual(post({**GOOD, "language": "en-IN"})[0], 400, "hi voice must not accept en-IN")
        self.assertEqual(post({**GOOD, "url": "https://evil.example"})[0], 400, "arbitrary upstream URL fields are refused")
        self.assertEqual(post({**GOOD, "pace": 5})[0], 400)
        self.assertEqual(post({**GOOD, "text": "a\x00b"})[0], 400)
        self.assertEqual(post(b"{not json", headers={"Content-Type": "application/json"})[0], 400)
        self.assertEqual(post(b"x" * 5000, headers={"Content-Type": "application/json"})[0], 413)
        self.assertEqual(post(b"{}", headers={"Content-Type": "text/plain"})[0], 415)
        self.assertEqual(self.stub.requests, [])

    def test_provider_failures_are_sanitized(self):
        self.app.voice.limiter = RateLimiter(100)
        cases = {"auth": (502, "provider_auth_failed"), "quota": (502, "provider_quota"), "limited": (429, "provider_rate_limited"),
                 "broken": (502, "upstream_error"), "notwav": (502, "bad_audio"), "badjson": (502, "bad_audio"), "huge": (502, "bad_audio")}
        for mode, (status, code) in cases.items():
            self.stub.mode = mode
            got_status, _, body = self.app.request("POST", "/api/voice/synthesize", GOOD)
            self.assertEqual((got_status, json.loads(body)["error"]["code"]), (status, code), mode)
            self.assertNotIn(b"secret-detail", body)
            self.assertNotIn(KEY.encode(), body)

    def test_local_rate_limit_applies_and_sets_retry_after(self):
        statuses = [self.app.request("POST", "/api/voice/synthesize", GOOD)[0] for _ in range(7)]
        self.assertEqual(statuses[:5], [200] * 5)
        self.assertEqual(statuses[5], 429)
        _, headers, _ = self.app.request("POST", "/api/voice/synthesize", GOOD)
        self.assertIn("Retry-After", headers)
        self.assertEqual(len(self.stub.requests), 5)


def webm_bytes(size=2048):
    return b"\x1a\x45\xdf\xa3" + b"\x00" * (size - 4)


def ogg_bytes(size=2048):
    return b"OggS" + b"\x00" * (size - 4)


def mp4_bytes(size=2048):
    return b"\x00\x00\x00\x18ftypM4A " + b"\x00" * (size - 12)


class TranscriptionKeyless(unittest.TestCase):
    def test_transcribe_without_key_is_503_and_status_says_so(self):
        app = LiveApp(VoiceService(None))
        try:
            status, _, body = app.request("POST", "/api/voice/transcribe", webm_bytes(), headers={"Content-Type": "audio/webm"})
            self.assertEqual((status, json.loads(body)["error"]["code"]), (503, "voice_not_configured"))
            data = json.loads(app.request("GET", "/api/voice/status", origin=None)[2])
            self.assertFalse(data["transcription"]["configured"])
            self.assertEqual(data["transcription"]["model"], "saaras:v4")
        finally:
            app.close()


class TranscriptionWithStub(unittest.TestCase):
    """SIMULATED TRANSPORT of the documented POST /speech-to-text multipart contract."""

    def setUp(self):
        self.stub = ProviderStub()
        self.app = LiveApp(VoiceService(KEY, transport=self.stub.transport, rate_limiter=RateLimiter(6)))

    def tearDown(self):
        self.app.close()
        self.stub.close()

    def post(self, data, content_type="audio/webm", language="hi-IN", **kw):
        return self.app.request("POST", f"/api/voice/transcribe?language={language}", data, headers={"Content-Type": content_type}, **kw)

    def test_transcript_returned_and_provider_request_matches_docs(self):
        status, _, body = self.post(webm_bytes())
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(data["transcript"], "Ramesh ke yahan 3 din kaam kiya, 700 roz.")
        self.assertEqual(data["model"], "saaras:v4")
        self.assertNotIn(KEY.encode(), body)
        sent = self.stub.requests[0]
        self.assertEqual(sent["headers"]["api-subscription-key"], KEY)
        self.assertTrue(sent["headers"]["content-type"].startswith("multipart/form-data; boundary="))
        for fragment in (b'name="model"\r\n\r\nsaaras:v4', b'name="mode"\r\n\r\ntranscribe', b'name="language_code"\r\n\r\nhi-IN', b'filename="recording.webm"', b"Content-Type: audio/webm"):
            self.assertIn(fragment, sent["multipart"])
        self.assertIn(webm_bytes(), sent["multipart"])
        self.assertNotIn(b"translate", sent["multipart"].replace(b"transcribe", b""))

    def test_each_browser_container_is_accepted_with_matching_bytes(self):
        for content_type, data in (("audio/webm;codecs=opus", webm_bytes()), ("audio/ogg;codecs=opus", ogg_bytes()), ("audio/mp4", mp4_bytes()), ("audio/wav", wav_bytes(2000))):
            self.assertEqual(self.post(data, content_type)[0], 200, content_type)

    def test_unknown_language_triggers_documented_auto_detect(self):
        self.assertEqual(self.post(webm_bytes(), language="unknown")[0], 200)
        self.assertIn(b"language_code\"\r\n\r\nunknown", self.stub.requests[0]["multipart"])

    def test_malformed_uploads_never_reach_the_provider(self):
        cases = [
            (webm_bytes(), "audio/webm", "fr-FR", 400), (webm_bytes(), "audio/webm", "../x", 400),
            (b"", "audio/webm", "hi-IN", 400), (b"\x1a\x45\xdf\xa3", "audio/webm", "hi-IN", 400),
            (b"this is just text, labelled as audio " * 20, "audio/webm", "hi-IN", 415),
            (webm_bytes(), "audio/wav", "hi-IN", 415), (ogg_bytes(), "audio/webm", "hi-IN", 415),
            (webm_bytes(), "text/plain", "hi-IN", 415), (webm_bytes(), "application/json", "hi-IN", 415),
            (webm_bytes(voice_proxy.MAX_AUDIO_UPLOAD_BYTES + 1), "audio/webm", "hi-IN", 413),
        ]
        for data, content_type, language, expected in cases:
            try:
                got = self.post(data, content_type, language)[0]
            except (BrokenPipeError, ConnectionResetError):
                got = expected if expected == 413 else None  # server refused the oversized body before reading it all
            self.assertEqual(got, expected, (content_type, language, len(data)))
        self.assertEqual(self.stub.requests, [])

    def test_same_origin_and_host_enforced_for_uploads(self):
        self.assertEqual(self.post(webm_bytes(), origin="https://evil.example")[0], 403)
        self.assertEqual(self.post(webm_bytes(), origin=None)[0], 403)
        self.assertEqual(self.app.request("POST", "/api/voice/transcribe", webm_bytes(), headers={"Content-Type": "audio/webm", "Host": "attacker.example"}, origin="http://attacker.example")[0], 403)
        self.assertEqual(self.stub.requests, [])

    def test_truncated_upload_is_rejected(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.app.port, timeout=5)
        connection.putrequest("POST", "/api/voice/transcribe?language=hi-IN")
        for name, value in (("Origin", f"http://127.0.0.1:{self.app.port}"), ("Content-Type", "audio/webm"), ("Content-Length", "5000")):
            connection.putheader(name, value)
        connection.endheaders(webm_bytes(600))
        connection.sock.shutdown(__import__("socket").SHUT_WR)
        response = connection.getresponse()
        self.assertEqual(response.status, 400)
        connection.close()
        self.assertEqual(self.stub.requests, [])

    def test_provider_failures_are_sanitized(self):
        self.app.voice.stt_limiter = RateLimiter(100)
        cases = {"auth": (502, "provider_auth_failed"), "quota": (502, "provider_quota"), "limited": (429, "provider_rate_limited"),
                 "broken": (502, "upstream_error"), "badaudio": (502, "provider_rejected_audio"), "badjson": (502, "bad_transcript"), "notext": (502, "bad_transcript")}
        for mode, (status, code) in cases.items():
            self.stub.mode = mode
            got, _, body = self.post(webm_bytes())
            self.assertEqual((got, json.loads(body)["error"]["code"]), (status, code), mode)
            self.assertNotIn(b"secret-detail", body)
            self.assertNotIn(KEY.encode(), body)

    def test_transcript_is_cleaned_and_bounded(self):
        self.stub.mode = "dirty"
        data = json.loads(self.post(webm_bytes())[2])
        self.assertEqual(len(data["transcript"]), voice_proxy.MAX_TRANSCRIPT_CHARS)
        self.assertTrue(data["transcript"].startswith("abc xxx"))
        self.assertIsNone(data["language"])

    def test_rate_limit_is_separate_and_bounded(self):
        statuses = [self.post(webm_bytes())[0] for _ in range(8)]
        self.assertEqual(statuses[:6], [200] * 6)
        self.assertEqual(statuses[6], 429)
        self.assertEqual(len(self.stub.requests), 6)

    def test_timeout_maps_to_504(self):
        def slow(*_):
            raise TransportError("TimeoutError")
        with self.assertRaises(VoiceError) as caught:
            VoiceService(KEY, transport=slow).transcribe("audio/webm", webm_bytes())
        self.assertEqual((caught.exception.status, caught.exception.code), (504, "upstream_timeout"))

    def test_nothing_is_written_to_disk_by_the_server(self):
        before = {path for path in ROOT.rglob("*") if path.is_file() and "__pycache__" not in path.parts and ".git" not in path.parts}
        self.post(webm_bytes())
        after = {path for path in ROOT.rglob("*") if path.is_file() and "__pycache__" not in path.parts and ".git" not in path.parts}
        self.assertEqual(before, after)


class ServiceUnits(unittest.TestCase):
    def test_timeout_and_network_errors_map_to_gateway_codes(self):
        def failing(message):
            def transport(*_):
                raise TransportError(message)
            return transport
        for message, status, code in (("TimeoutError", 504, "upstream_timeout"), ("URLError", 502, "upstream_unreachable")):
            with self.assertRaises(VoiceError) as caught:
                VoiceService(KEY, transport=failing(message)).synthesize(GOOD)
            self.assertEqual((caught.exception.status, caught.exception.code), (status, code))

    def test_tls_failures_are_distinguished_and_verification_stays_on(self):
        def failing(*_):
            raise TransportError("TLSError")
        with self.assertRaises(VoiceError) as caught:
            VoiceService(KEY, transport=failing).transcribe("audio/webm", webm_bytes())
        self.assertEqual((caught.exception.status, caught.exception.code), (502, "upstream_tls"))
        context = voice_proxy.tls_context()
        self.assertEqual(context.verify_mode, __import__("ssl").CERT_REQUIRED)
        self.assertTrue(context.check_hostname)

    def test_malformed_key_is_treated_as_unconfigured(self):
        for bad in ("short", "has space in key", "line\nbreak-key-123", "x" * 300):
            service = VoiceService(bad)
            self.assertFalse(service.configured)
            self.assertIn("valid", service.status()["reason"])

    def test_default_transport_refuses_other_urls_and_does_not_follow_redirects(self):
        with self.assertRaises(TransportError):
            voice_proxy.urllib_transport("https://example.com/", {}, b"", 1)
        stub = ProviderStub()
        try:
            class Redirect(__import__("http.server").server.BaseHTTPRequestHandler):
                def do_POST(self):
                    self.rfile.read(int(self.headers["Content-Length"]))
                    self.send_response(307)
                    self.send_header("Location", f"http://127.0.0.1:{stub.server.server_port}/leak")
                    self.send_header("Content-Length", "0")
                    self.end_headers()

                def log_message(self, *args):
                    pass
            redirector = ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
            threading.Thread(target=redirector.serve_forever, daemon=True).start()
            import urllib.request
            opener = urllib.request.build_opener(voice_proxy._NoRedirect)
            request = urllib.request.Request(f"http://127.0.0.1:{redirector.server_port}/", data=b"{}", headers={voice_proxy.KEY_HEADER: KEY}, method="POST")
            with self.assertRaises(urllib.error.HTTPError) as caught:
                opener.open(request, timeout=3)
            self.assertEqual(caught.exception.code, 307)
            caught.exception.close()
            self.assertEqual(stub.requests, [], "the key must not be replayed to the redirect target")
            redirector.shutdown()
            redirector.server_close()
        finally:
            stub.close()

    def test_rate_limiter_window_expires(self):
        now = [0.0]
        limiter = RateLimiter(2, window=60, clock=lambda: now[0])
        limiter.check("a"); limiter.check("a")
        with self.assertRaises(VoiceError):
            limiter.check("a")
        limiter.check("b")
        now[0] = 61
        limiter.check("a")


class EnvLoading(unittest.TestCase):
    def write(self, text):
        handle = tempfile.NamedTemporaryFile("w", suffix=".env", delete=False, encoding="utf-8")
        handle.write(text)
        handle.close()
        self.addCleanup(os.unlink, handle.name)
        return handle.name

    def test_parses_plain_values_without_executing_or_expanding(self):
        marker = tempfile.NamedTemporaryFile(delete=False)
        marker.close()
        os.unlink(marker.name)
        path = self.write(f'# comment\nexport SARVAM_API_KEY="abc12345-$(touch {marker.name})"\nPORT=9000 # note\nUNKNOWN=1\nHOST=`touch {marker.name}`\nbad line\n')
        values = voice_proxy.parse_env_file(path)
        self.assertEqual(values["SARVAM_API_KEY"], f"abc12345-$(touch {marker.name})")
        self.assertEqual(values["PORT"], "9000")
        self.assertNotIn("UNKNOWN", values)
        self.assertFalse(os.path.exists(marker.name), "env parsing must never run shell content")

    def test_environment_wins_and_empty_environment_value_is_unset(self):
        path = self.write("SARVAM_API_KEY=file-key-12345\nPORT=1111\n")
        self.assertEqual(voice_proxy.load_settings(path, {"SARVAM_API_KEY": "env-key-12345"})["SARVAM_API_KEY"], "env-key-12345")
        self.assertEqual(voice_proxy.load_settings(path, {"SARVAM_API_KEY": ""})["SARVAM_API_KEY"], "file-key-12345")
        self.assertEqual(voice_proxy.load_settings(path, {})["PORT"], "1111")

    def test_missing_oversized_or_binary_env_file_is_ignored(self):
        self.assertEqual(voice_proxy.load_settings("/nonexistent/.env", {}), {})
        self.assertEqual(voice_proxy.parse_env_file(self.write("A=" + "x" * 20000)), {})


if __name__ == "__main__":
    unittest.main()
