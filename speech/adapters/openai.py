"""OpenAI REST adapter (transcriptions + speech).

CONTRACT-STUB ONLY: coded to the documented REST contract and tested against an offline stub. It has
never been called with a real key from this project, so it is not live-verified.

Facts checked on 2026-11-29 against developers.openai.com (copies in the build artifact's research/):
* POST https://api.openai.com/v1/audio/transcriptions, multipart, `Authorization: Bearer`.
  Recommended model `gpt-transcribe`; expected languages go in repeated `languages[]` fields (the singular
  `language` must not be sent with it); response JSON `{"text": ..., "languages": [{"code": "fr"}]}`;
  files up to 25 MB; flac/mp3/mp4/mpeg/mpga/m4a/ogg/wav/webm. whisper-1 and gpt-4o-*-transcribe are
  deprecated (shutdown 2027-02-26).
* POST https://api.openai.com/v1/audio/speech, JSON {model, input<=4096, voice, response_format, speed}
  returns raw audio. tts-1, tts-1-hd and gpt-4o-mini-tts are DEPRECATED and shut down 2027-01-06; the
  documented replacement is the Realtime API, which this project does not implement or advertise.
  OpenAI's usage policy requires telling listeners the voice is AI-generated.
"""
import json
import re

from .. import policy
from ..contracts import Descriptor, Privacy, ProviderFailure, SpeechAudio, SttCaps, Transcript, TtsCaps, Voice

ID = "openai"
KEY_ENV = "OPENAI_API_KEY"
STT_URL = "https://api.openai.com/v1/audio/transcriptions"
TTS_URL = "https://api.openai.com/v1/audio/speech"
STT_MODEL = "gpt-transcribe"
TTS_MODEL = "gpt-4o-mini-tts"
STT_LANGUAGES = ("hi-IN", "en-IN", "unknown")
TTS_LANGUAGES = ("hi-IN", "en-IN")
# `languages[]` hints (ISO 639-1). Hindi speech is often mixed with English, so hi-IN sends both.
LANGUAGE_HINTS = {"hi-IN": ("hi", "en"), "en-IN": ("en",), "unknown": ()}
_UPLOAD_NAME = {"webm": ("recording.webm", "audio/webm"), "ogg": ("recording.ogg", "audio/ogg"), "mp4": ("recording.m4a", "audio/mp4"), "wav": ("recording.wav", "audio/wav")}
_BUILT_IN = ("alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar")
VOICES = tuple(
    Voice(id=name, label=f"{name.capitalize()} · OpenAI built-in", languages=TTS_LANGUAGES, model=TTS_MODEL,
          note="Built-in voice; docs say voices are optimized for English. Hindi quality is not verified.")
    for name in _BUILT_IN
)
VOICE_BY_ID = {voice.id: voice for voice in VOICES}
DOCS = "https://developers.openai.com/api/docs/guides/text-to-speech"


class OpenAIAdapter:
    descriptor = Descriptor(
        id=ID, label="OpenAI", env_keys=(KEY_ENV,),
        urls={"stt": STT_URL, "tts": TTS_URL},
        privacy=Privacy(
            operator="OpenAI",
            sends="Your short voice recording (speech to text) or the short reply text (spoken replies), through this server. Never the ledger.",
            stores="hisaboo keeps neither audio nor text. How long OpenAI retains API requests is governed by OpenAI, not by hisaboo.",
            disclosure="The recording goes via your own server to OpenAI and the text comes back. Spoken replies are AI-generated voices.",
        ),
        verification="contract-stub",
        docs=DOCS,
        deprecation={"tts": "OpenAI schedules the REST speech models for shutdown on 2027-01-06; its replacement (Realtime API) is not implemented here.",
                     "stt": "gpt-transcribe is the current documented model; earlier whisper/gpt-4o transcribe models are deprecated by OpenAI."},
        stt=SttCaps(model=STT_MODEL, languages=STT_LANGUAGES, formats=tuple(name for name, _ in policy.AUDIO_KINDS), max_bytes=policy.MAX_AUDIO_UPLOAD_BYTES, max_seconds=policy.MAX_RECORDING_SECONDS),
        tts=TtsCaps(languages=TTS_LANGUAGES, voices=VOICES, max_chars=policy.MAX_TEXT_CHARS),
        notes=("Not live-tested: no OpenAI credentials are configured for this project; behaviour is proven only against an offline contract stub.",),
    )

    def voice(self, voice_id):
        return VOICE_BY_ID.get(voice_id) if isinstance(voice_id, str) else None

    def transcribe(self, clip, language, key, transport, timeout):
        filename, content_type = _UPLOAD_NAME[clip.container]
        fields = [("model", STT_MODEL)] + [("languages[]", code) for code in LANGUAGE_HINTS[language]]
        form_type, body = policy.build_multipart(fields, filename, content_type, clip.data)
        headers = {"Authorization": f"Bearer {key}", "Content-Type": form_type, "Accept": "application/json"}
        status, raw = transport(STT_URL, headers, body, timeout)
        failure = policy.classify_status(status)
        if failure:
            raise failure
        try:
            data = json.loads(raw)
            text = data["text"]
            if not isinstance(text, str):
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise ProviderFailure("bad_response") from None
        detected = None
        languages = data.get("languages")
        if isinstance(languages, list) and languages and isinstance(languages[0], dict):
            code = languages[0].get("code")
            if isinstance(code, str) and re.fullmatch(r"[a-z]{2,3}", code):
                detected = {"hi": "hi-IN", "en": "en-IN"}.get(code)  # only languages the app understands
        return Transcript(text=policy.clean_transcript(text), language=detected, provider=ID, model=STT_MODEL)

    def synthesize(self, text, voice, language, pace, key, transport, timeout):
        body = json.dumps({"model": TTS_MODEL, "input": text, "voice": voice.id, "response_format": "wav", "speed": pace}).encode("utf-8")
        headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json", "Accept": "audio/wav"}
        status, raw = transport(TTS_URL, headers, body, timeout)
        failure = policy.classify_status(status)
        if failure:
            raise failure
        if len(raw) > policy.MAX_AUDIO_BYTES or not policy.is_wav(raw):
            raise ProviderFailure("bad_response")
        return SpeechAudio(data=raw, content_type="audio/wav", provider=ID)


ADAPTER = OpenAIAdapter()
