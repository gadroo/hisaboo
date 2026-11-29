"""Contract tests for the speech registry, router and both server adapters.

SIMULATED TRANSPORT / CONTRACT-STUB: every provider call goes to an in-process fake that
mimics the documented wire contract. Sarvam's contract was also exercised live in phase 1
(owner's own key, synthetic audio); the OpenAI adapter has NEVER been called live (no
credentials) and is verified only against this stub. Nothing here contacts a network.
"""
import base64
import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))
import run  # noqa: E402
from speech import policy, registry  # noqa: E402
from speech.contracts import TransportError, VoiceError  # noqa: E402
from speech.registry import ADAPTERS, BY_ID, SpeechRouter  # noqa: E402
from test_voice_proxy import LiveApp, mp4_bytes, ogg_bytes, wav_bytes, webm_bytes  # noqa: E402

SARVAM_KEY = "sarvam-test-key-0123456789"
OPENAI_KEY = "sk-test-openai-0123456789abcdef"
SECRET = "secret-detail-from-provider"


class FakeTransport:
    """Records every call; replies per URL. `modes` maps a URL to a behaviour name."""

    def __init__(self):
        self.calls = []
        self.modes = {}

    def __call__(self, url, headers, body, timeout):
        self.calls.append({"url": url, "headers": dict(headers), "body": body, "timeout": timeout})
        mode = self.modes.get(url, "ok")
        if mode == "unreachable":
            raise TransportError("URLError")
        if mode == "timeout":
            raise TransportError("TimeoutError")
        if mode in {"auth": 401, "quota": 402, "limited": 429, "broken": 500, "rejected": 400}:
            pass
        codes = {"auth": 401, "quota": 402, "limited": 429, "broken": 500, "rejected": 400}
        if mode in codes:
            return codes[mode], json.dumps({"error": {"message": SECRET}}).encode()
        if url.endswith("/speech-to-text"):
            return 200, json.dumps({"transcript": "Ramesh ke yahan 3 din kaam kiya", "language_code": "hi-IN"}).encode()
        if url.endswith("/text-to-speech"):
            return 200, json.dumps({"audios": [base64.b64encode(wav_bytes()).decode()]}).encode()
        if url.endswith("/audio/transcriptions"):
            if mode == "badjson":
                return 200, b"<html>"
            return 200, json.dumps({"text": "Ramesh ke yahan 3 din kaam kiya", "languages": [{"code": "hi"}]}).encode()
        if url.endswith("/audio/speech"):
            return 200, b"not a wav" if mode == "notwav" else wav_bytes()
        raise AssertionError(url)


def router(stt="sarvam", tts="sarvam", keys=(SARVAM_KEY, OPENAI_KEY), transport=None, **extra):
    settings = {"HISABOO_STT_PROVIDER": stt, "HISABOO_TTS_PROVIDER": tts, **extra}
    if keys[0]:
        settings["SARVAM_API_KEY"] = keys[0]
    if keys[1]:
        settings["OPENAI_API_KEY"] = keys[1]
    transport = transport or FakeTransport()
    return SpeechRouter(settings, transport=transport, rate_limiter=policy.RateLimiter(100)), transport


def multipart_fields(body):
    fields = []
    for part in body.split(b"\r\n--")[:-1] if False else body.split(b"--hisaboo")[1:]:
        if b'name="' in part:
            name = part.split(b'name="', 1)[1].split(b'"', 1)[0].decode()
            value = part.split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n", 1)[0] if name != "file" else b"<file>"
            fields.append((name, value.decode() if name != "file" else "<file>"))
    return fields


class RegistryDerivation(unittest.TestCase):
    def test_env_keys_and_urls_derive_from_descriptors(self):
        for adapter in ADAPTERS:
            for env in adapter.descriptor.env_keys:
                self.assertIn(env, registry.ENV_KEYS)
            for url in adapter.descriptor.allowed_urls:
                self.assertIn(url, registry.ALL_URLS)
                self.assertTrue(url.startswith("https://"))
        self.assertEqual({a.descriptor.id for a in ADAPTERS}, {"sarvam", "openai"})

    def test_status_lists_come_from_the_registry_only(self):
        service, _ = router()
        status = service.status()
        for kind in ("stt", "tts"):
            self.assertEqual([p["id"] for p in status[kind]["providers"]], [a.descriptor.id for a in ADAPTERS])
        voices = {p["id"]: p["voices"] for p in status["tts"]["providers"]}
        self.assertEqual({v["id"] for v in voices["openai"]}, {v.id for v in BY_ID["openai"].descriptor.tts.voices})
        self.assertGreater(len(voices["sarvam"]), 5)

    def test_unconfigured_provider_is_listed_with_reason_and_no_voices_or_secrets(self):
        service, _ = router(keys=(SARVAM_KEY, None))
        status = service.status()
        openai = next(p for p in status["tts"]["providers"] if p["id"] == "openai")
        self.assertFalse(openai["configured"])
        self.assertEqual(openai["voices"], [])
        self.assertIn("not configured", openai["reason"])
        self.assertEqual(openai["verification"], "contract-stub")
        self.assertIn("2027-01-06", openai["deprecation"])
        blob = json.dumps(status)
        for secret in (SARVAM_KEY, OPENAI_KEY):
            self.assertNotIn(secret, blob)

    def test_keyless_start_reports_everything_unconfigured(self):
        service, _ = router(keys=(None, None))
        status = service.status()
        self.assertFalse(status["configured"])
        self.assertFalse(status["transcription"]["configured"])
        self.assertTrue(all(not p["configured"] for k in ("stt", "tts") for p in status[k]["providers"]))
        with self.assertRaises(VoiceError) as ctx:
            service.synthesize({"text": "x", "voice": "alloy", "language": "en-IN"})
        self.assertEqual((ctx.exception.status, ctx.exception.code), (503, "voice_not_configured"))

    def test_deprecation_and_verification_labels_are_present_for_both_adapters(self):
        self.assertEqual(BY_ID["sarvam"].descriptor.verification, "live-verified-phase1")
        self.assertEqual(BY_ID["openai"].descriptor.verification, "contract-stub")
        self.assertIsNone(BY_ID["sarvam"].descriptor.deprecation)

    def test_sample_paths_exist_for_listed_samples(self):
        for voice in BY_ID["sarvam"].descriptor.tts.voices:
            if voice.sample:
                self.assertTrue((ROOT / "web" / voice.sample.lstrip("/")).is_file(), voice.sample)


class IndependentSelection(unittest.TestCase):
    def test_stt_openai_tts_sarvam_use_the_right_wire_formats(self):
        service, transport = router(stt="openai", tts="sarvam")
        result = service.transcribe("audio/webm", webm_bytes(), "hi-IN")
        self.assertEqual(result["provider"], "openai")
        self.assertEqual(result["model"], "gpt-transcribe")
        self.assertEqual(result["language"], "hi-IN")
        call = transport.calls[-1]
        self.assertEqual(call["url"], "https://api.openai.com/v1/audio/transcriptions")
        self.assertEqual(call["headers"]["Authorization"], f"Bearer {OPENAI_KEY}")
        self.assertNotIn("api-subscription-key", call["headers"])
        fields = multipart_fields(call["body"])
        self.assertIn(("model", "gpt-transcribe"), fields)
        self.assertEqual([v for k, v in fields if k == "languages[]"], ["hi", "en"])
        self.assertNotIn("language", [k for k, _ in fields], "singular language must not accompany languages[]")
        content_type, audio = service.synthesize({"text": "नमस्ते", "voice": "bulbul:v4-flash/aparna_hi_customer", "language": "hi-IN"})
        self.assertEqual(content_type, "audio/wav")
        self.assertEqual(audio, wav_bytes())
        call = transport.calls[-1]
        self.assertEqual(call["url"], "https://api.sarvam.ai/text-to-speech")
        self.assertEqual(call["headers"]["api-subscription-key"], SARVAM_KEY)
        self.assertNotIn("Authorization", call["headers"])

    def test_stt_sarvam_tts_openai_use_the_right_wire_formats(self):
        service, transport = router(stt="sarvam", tts="openai")
        result = service.transcribe("audio/wav", wav_bytes(1200), "en-IN")
        self.assertEqual((result["provider"], result["model"]), ("sarvam", "saaras:v4"))
        sent = transport.calls[-1]
        self.assertEqual(sent["url"], "https://api.sarvam.ai/speech-to-text")
        self.assertIn(("language_code", "en-IN"), multipart_fields(sent["body"]))
        content_type, audio = service.synthesize({"text": "Hello", "voice": "coral", "language": "en-IN", "pace": 1.1})
        self.assertEqual((content_type, audio), ("audio/wav", wav_bytes()))
        sent = transport.calls[-1]
        self.assertEqual(sent["url"], "https://api.openai.com/v1/audio/speech")
        body = json.loads(sent["body"])
        self.assertEqual(body, {"model": "gpt-4o-mini-tts", "input": "Hello", "voice": "coral", "response_format": "wav", "speed": 1.1})
        self.assertEqual(sent["headers"]["Authorization"], f"Bearer {OPENAI_KEY}")

    def test_unknown_auto_language_sends_no_language_hint_to_openai(self):
        service, transport = router(stt="openai")
        service.transcribe("audio/ogg", ogg_bytes(), "unknown")
        self.assertNotIn("languages[]", [k for k, _ in multipart_fields(transport.calls[-1]["body"])])
        service.transcribe("audio/mp4", mp4_bytes(), "en-IN")
        self.assertEqual([v for k, v in multipart_fields(transport.calls[-1]["body"]) if k == "languages[]"], ["en"])

    def test_default_provider_is_sarvam_and_none_disables(self):
        service = SpeechRouter({"SARVAM_API_KEY": SARVAM_KEY}, transport=FakeTransport())
        self.assertEqual(service.active, {"stt": "sarvam", "tts": "sarvam"})
        service = SpeechRouter({"SARVAM_API_KEY": SARVAM_KEY, "HISABOO_TTS_PROVIDER": "none"}, transport=FakeTransport())
        self.assertIsNone(service.active["tts"])
        with self.assertRaises(VoiceError) as ctx:
            service.synthesize({"text": "x", "voice": "v", "language": "hi-IN"})
        self.assertEqual(ctx.exception.status, 503)
        self.assertTrue(service.status()["transcription"]["configured"])
        self.assertFalse(service.status()["configured"])

    def test_unsupported_provider_names_fail_clearly_but_start(self):
        service, transport = router(stt="gemini-live", tts="sarvam")
        self.assertIn("gemini-live", service.status()["stt"]["problem"])
        with self.assertRaises(VoiceError) as ctx:
            service.transcribe("audio/webm", webm_bytes(), "hi-IN")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (503, "provider_unsupported"))
        self.assertEqual(transport.calls, [])
        self.assertTrue(service.status()["configured"], "TTS is independent of the bad STT setting")

    def test_selected_provider_without_key_is_503_and_other_vendor_is_not_used(self):
        service, transport = router(stt="openai", tts="openai", keys=(SARVAM_KEY, None))
        for call in (lambda: service.transcribe("audio/webm", webm_bytes(), "hi-IN"), lambda: service.synthesize({"text": "x", "voice": "coral", "language": "en-IN"})):
            with self.assertRaises(VoiceError) as ctx:
                call()
            self.assertEqual((ctx.exception.status, ctx.exception.code), (503, "voice_not_configured"))
        self.assertEqual(transport.calls, [], "a configured Sarvam key must not become a silent fallback")

    def test_invalid_key_shape_is_reported_not_used(self):
        service, transport = router(keys=("short", None))
        self.assertIn("does not look like a valid key", service.reason("sarvam"))
        with self.assertRaises(VoiceError):
            service.transcribe("audio/webm", webm_bytes(), "hi-IN")
        self.assertEqual(transport.calls, [])

    def test_request_provider_is_validated_never_a_routing_choice(self):
        service, transport = router(stt="sarvam", tts="sarvam")
        with self.assertRaises(VoiceError) as ctx:
            service.transcribe("audio/webm", webm_bytes(), "hi-IN", provider="openai")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (409, "provider_not_active"))
        with self.assertRaises(VoiceError) as ctx:
            service.transcribe("audio/webm", webm_bytes(), "hi-IN", provider="evil")
        self.assertEqual((ctx.exception.status, ctx.exception.code), (400, "unsupported_provider"))
        with self.assertRaises(VoiceError) as ctx:
            service.synthesize({"text": "x", "voice": "coral", "language": "en-IN", "provider": "openai"})
        self.assertEqual(ctx.exception.code, "provider_not_active")
        self.assertEqual(transport.calls, [])
        self.assertEqual(service.transcribe("audio/webm", webm_bytes(), "hi-IN", provider="sarvam")["provider"], "sarvam")

    def test_voice_ids_are_scoped_to_the_active_provider(self):
        service, transport = router(tts="openai")
        with self.assertRaises(VoiceError) as ctx:
            service.synthesize({"text": "x", "voice": "bulbul:v4-flash/aparna_hi_customer", "language": "hi-IN"})
        self.assertEqual(ctx.exception.code, "unsupported_voice")
        self.assertEqual(transport.calls, [])


class NoSilentFallback(unittest.TestCase):
    def test_failure_of_the_selected_vendor_never_reaches_the_other(self):
        for failure in ("auth", "quota", "limited", "broken", "unreachable", "timeout", "rejected"):
            service, transport = router(stt="openai", tts="openai")
            transport.modes["https://api.openai.com/v1/audio/transcriptions"] = failure
            transport.modes["https://api.openai.com/v1/audio/speech"] = failure
            with self.assertRaises(VoiceError) as ctx:
                service.transcribe("audio/webm", webm_bytes(), "hi-IN")
            self.assertGreaterEqual(ctx.exception.status, 400)
            self.assertNotIn(SECRET, ctx.exception.message)
            self.assertNotIn(OPENAI_KEY, ctx.exception.message)
            with self.assertRaises(VoiceError):
                service.synthesize({"text": "x", "voice": "coral", "language": "en-IN"})
            self.assertTrue(all("openai.com" in c["url"] for c in transport.calls), failure)
            self.assertEqual(len(transport.calls), 2)

    def test_one_utterance_makes_exactly_one_upstream_call(self):
        service, transport = router(stt="sarvam")
        service.transcribe("audio/webm", webm_bytes(), "hi-IN")
        self.assertEqual(len(transport.calls), 1)

    def test_adapter_transport_is_bound_to_its_own_urls(self):
        service, transport = router()
        bound = service._bound(BY_ID["openai"])
        with self.assertRaises(TransportError):
            bound("https://api.sarvam.ai/speech-to-text", {}, b"", 1)
        with self.assertRaises(TransportError):
            bound("https://evil.example/", {"Authorization": "x"}, b"", 1)
        self.assertEqual(transport.calls, [])

    def test_real_transport_refuses_non_allowlisted_and_plain_http(self):
        for url in ("http://api.openai.com/v1/audio/speech", "https://evil.example/x"):
            with self.assertRaises(TransportError):
                policy.urllib_transport(url, {}, b"", 1, allowed=registry.ALL_URLS)

    def test_bad_provider_responses_are_sanitised(self):
        service, transport = router(stt="openai", tts="openai")
        transport.modes["https://api.openai.com/v1/audio/transcriptions"] = "badjson"
        transport.modes["https://api.openai.com/v1/audio/speech"] = "notwav"
        with self.assertRaises(VoiceError) as ctx:
            service.transcribe("audio/webm", webm_bytes(), "hi-IN")
        self.assertEqual(ctx.exception.code, "bad_transcript")
        with self.assertRaises(VoiceError) as ctx:
            service.synthesize({"text": "x", "voice": "coral", "language": "en-IN"})
        self.assertEqual(ctx.exception.code, "bad_audio")


class HttpFacade(unittest.TestCase):
    def test_http_routes_validate_provider_and_report_split_status(self):
        service, transport = router(stt="openai", tts="sarvam")
        app = LiveApp(service)
        try:
            status, _, body = app.request("GET", "/api/voice/status", origin=None)
            data = json.loads(body)
            self.assertEqual((data["stt"]["active"], data["tts"]["active"]), ("openai", "sarvam"))
            self.assertEqual(data["transcription"]["provider"], "openai")
            self.assertEqual(data["provider"], "sarvam")
            for secret in (SARVAM_KEY, OPENAI_KEY):
                self.assertNotIn(secret.encode(), body)
            status, _, body = app.request("POST", "/api/voice/transcribe?language=hi-IN&provider=sarvam", webm_bytes(), headers={"Content-Type": "audio/webm"})
            self.assertEqual(status, 409)
            self.assertEqual(json.loads(body)["error"]["code"], "provider_not_active")
            status, _, body = app.request("POST", "/api/voice/transcribe?language=hi-IN&provider=openai", webm_bytes(), headers={"Content-Type": "audio/webm"})
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["provider"], "openai")
            self.assertEqual(len(transport.calls), 1)
        finally:
            app.close()

    def test_provider_switch_under_an_open_page_is_refused_over_http_for_stt_and_tts_with_no_upstream_call(self):
        service, transport = router(stt="sarvam", tts="sarvam")
        app = LiveApp(service)
        try:
            # a page loaded while the server used sarvam for both; the operator then switches both directions
            service.active["stt"], service.active["tts"] = "openai", "openai"
            status, _, body = app.request("POST", "/api/voice/transcribe?language=hi-IN&provider=sarvam", webm_bytes(), headers={"Content-Type": "audio/webm"})
            self.assertEqual((status, json.loads(body)["error"]["code"]), (409, "provider_not_active"))
            status, _, body = app.request("POST", "/api/voice/synthesize", {"text": "x", "voice": "bulbul:v4-flash/aparna_hi_customer", "language": "hi-IN", "provider": "sarvam"})
            self.assertEqual((status, json.loads(body)["error"]["code"]), (409, "provider_not_active"))
            self.assertEqual(transport.calls, [], "neither vendor received anything")
        finally:
            app.close()

    def test_csp_allows_wasm_but_no_remote_scripts_or_unsafe_eval(self):
        service, _ = router()
        app = LiveApp(service)
        try:
            _, headers, _ = app.request("GET", "/", origin=None)
            csp = headers["Content-Security-Policy"]
            self.assertIn("script-src 'self' 'wasm-unsafe-eval'", csp)
            self.assertIn("worker-src 'self'", csp)
            self.assertNotIn("'unsafe-eval'", csp)
            self.assertNotIn("'unsafe-inline'", csp)
            self.assertNotIn("http", csp.replace("http://", ""), "no remote origins")
        finally:
            app.close()


class EnvConfig(unittest.TestCase):
    def test_env_file_supports_provider_choices_and_ignores_unknown_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ".env"
            path.write_text(f"HISABOO_STT_PROVIDER=openai\nOPENAI_API_KEY={OPENAI_KEY}\nEVIL=1\n")
            settings = policy.load_settings(registry.ENV_KEYS, path, environ={})
            self.assertEqual(settings["HISABOO_STT_PROVIDER"], "openai")
            self.assertNotIn("EVIL", settings)
            service = SpeechRouter(settings, transport=FakeTransport())
            self.assertTrue(service.is_configured("openai"))
            self.assertFalse(service.is_configured("sarvam"))

    def test_bare_provider_names_are_accepted_and_prefixed_wins(self):
        keys = {"SARVAM_API_KEY": SARVAM_KEY, "OPENAI_API_KEY": OPENAI_KEY}
        service = SpeechRouter({**keys, "STT_PROVIDER": "openai", "TTS_PROVIDER": "none"}, transport=FakeTransport())
        self.assertEqual(service.status()["stt"]["active"], "openai")
        both = SpeechRouter({**keys, "STT_PROVIDER": "openai", "HISABOO_STT_PROVIDER": "sarvam"}, transport=FakeTransport())
        self.assertEqual(both.status()["stt"]["active"], "sarvam")


if __name__ == "__main__":
    unittest.main()
