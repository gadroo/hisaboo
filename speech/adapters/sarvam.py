"""Sarvam AI adapter. Wire format and ids are unchanged from the phase-1 build.

Live-verified in phase 1 (real WAV/WebM transcription and two generated Hindi voices with
the author's own key; not a human microphone or voice-quality test). Provider facts: docs.sarvam.ai
(see voice-provider-notes.md).
"""
import base64
import binascii
import json

from .. import policy
from ..contracts import Descriptor, Privacy, ProviderFailure, SpeechAudio, SttCaps, Transcript, TtsCaps, Voice

ID = "sarvam"
KEY_ENV = "SARVAM_API_KEY"
KEY_HEADER = "api-subscription-key"
STT_URL = "https://api.sarvam.ai/speech-to-text"  # multipart/form-data per the REST docs
TTS_URL = "https://api.sarvam.ai/text-to-speech"
STT_MODEL = "saaras:v4"  # docs: "always set model=saaras:v4"; v3 is legacy
STT_MODE = "transcribe"  # original language, not translated
STT_LANGUAGES = ("hi-IN", "en-IN", "unknown")  # "unknown" = documented auto-detect
TTS_MODELS = ("bulbul:v4-flash", "bulbul:v3")
TTS_LANGUAGES = ("hi-IN", "en-IN")
VOICES_DOC = "https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/voices"
_UPLOAD_NAME = {"webm": ("recording.webm", "audio/webm"), "ogg": ("recording.ogg", "audio/ogg"), "mp4": ("recording.m4a", "audio/mp4"), "wav": ("recording.wav", "audio/wav")}


def _voice(model, speaker, languages, label, note, sample=None):
    return Voice(id=f"{model}/{speaker}", label=label, languages=tuple(languages), note=note, model=model, sample=sample)


# Every speaker appears in the Sarvam voices catalog. Being listed is NOT a quality claim;
# the browser requires a person to hear a genuine sample before a voice can be chosen. Two
# voices have pre-generated samples (web/samples, author-run generation); others need a live audition.
VOICES = (
    _voice("bulbul:v4-flash", "aparna_hi_customer", ["hi-IN"], "Aparna · Hindi · customer care", "Docs rank 1 Hindi voice for customer-care and appointments (female).", "/samples/sarvam-aparna_hi_customer.wav"),
    _voice("bulbul:v4-flash", "shubh_hi_customer", ["hi-IN"], "Shubh · Hindi · customer care", "Docs rank 1 Hindi male voice for customer care.", "/samples/sarvam-shubh_hi_customer.wav"),
    _voice("bulbul:v4-flash", "simran_hi_conversation", ["hi-IN"], "Simran · Hindi · conversation", "Conversational Hindi persona from the catalog."),
    _voice("bulbul:v4-flash", "ritu_hi_conversation", ["hi-IN"], "Ritu · Hindi · conversation", "Conversational Hindi persona from the catalog."),
    _voice("bulbul:v4-flash", "roopa_hi_conversational", ["hi-IN"], "Roopa · Hindi · conversational", "Conversational Hindi persona from the catalog."),
    _voice("bulbul:v4-flash", "kavya_hi_conversational", ["hi-IN"], "Kavya · Hindi · conversational", "Conversational Hindi persona from the catalog."),
    _voice("bulbul:v4-flash", "ishita_hi_numbers", ["hi-IN"], "Ishita · Hindi · numbers", "Style name suggests number reading; how it sounds is not verified."),
    _voice("bulbul:v3", "priya", ["hi-IN", "en-IN"], "Priya · classic v3", "Named speaker on the older bulbul:v3 model."),
    _voice("bulbul:v3", "shubh", ["hi-IN", "en-IN"], "Shubh · classic v3", "API default speaker on bulbul:v3."),
    _voice("bulbul:v4-flash", "simran_en_customer", ["en-IN"], "Simran · English · customer care", "Used in Sarvam's own English examples."),
    _voice("bulbul:v4-flash", "aparna_en_companion", ["en-IN"], "Aparna · English · companion", "Docs pick for empathetic English support."),
)
VOICE_BY_ID = {voice.id: voice for voice in VOICES}


class SarvamAdapter:
    descriptor = Descriptor(
        id=ID, label="Sarvam AI", env_keys=(KEY_ENV,),
        urls={"stt": STT_URL, "tts": TTS_URL},
        privacy=Privacy(
            operator="Sarvam AI (India)",
            sends="Your short voice recording (speech to text) or the short reply text (spoken replies), through this server. Never the ledger.",
            stores="hisaboo keeps neither audio nor text. How long Sarvam retains requests is governed by Sarvam, not by hisaboo.",
            disclosure="The recording goes via your own server to Sarvam AI and the text comes back.",
        ),
        verification="live-verified-phase1",
        docs=VOICES_DOC,
        stt=SttCaps(model=STT_MODEL, languages=STT_LANGUAGES, formats=tuple(name for name, _ in policy.AUDIO_KINDS), max_bytes=policy.MAX_AUDIO_UPLOAD_BYTES, max_seconds=policy.MAX_RECORDING_SECONDS, mode=STT_MODE),
        tts=TtsCaps(languages=TTS_LANGUAGES, voices=VOICES, max_chars=policy.MAX_TEXT_CHARS),
        notes=("Earlier live verification used synthetic audio and generated voices; it is not a human microphone or listening test.",),
    )

    def voice(self, voice_id):
        return VOICE_BY_ID.get(voice_id) if isinstance(voice_id, str) else None

    # ---- speech to text
    def transcribe(self, clip, language, key, transport, timeout):
        filename, content_type = _UPLOAD_NAME[clip.container]
        form_type, body = policy.build_multipart({"model": STT_MODEL, "mode": STT_MODE, "language_code": language}, filename, content_type, clip.data)
        headers = {KEY_HEADER: key, "Content-Type": form_type, "Accept": "application/json"}
        status, raw = transport(STT_URL, headers, body, timeout)
        failure = policy.classify_status(status)
        if failure:
            raise failure
        try:
            data = json.loads(raw)
            transcript = data["transcript"]
            if not isinstance(transcript, str):
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise ProviderFailure("bad_response") from None
        detected = data.get("language_code")
        return Transcript(text=policy.clean_transcript(transcript), language=detected if isinstance(detected, str) and policy.LANGUAGE_TAG.fullmatch(detected) else None, provider=ID, model=STT_MODEL)

    # ---- text to speech
    def synthesize(self, text, voice, language, pace, key, transport, timeout):
        body = json.dumps({
            "text": text, "language_code": language, "model": voice.model, "speaker": voice.id.split("/", 1)[1],
            "pace": pace, "speech_sample_rate": 22050, "output_audio_codec": "wav",
        }).encode("utf-8")
        headers = {KEY_HEADER: key, "Content-Type": "application/json", "Accept": "application/json"}
        status, raw = transport(TTS_URL, headers, body, timeout)
        failure = policy.classify_status(status)
        if failure:
            raise failure
        if len(raw) > policy.MAX_UPSTREAM_BYTES:
            raise ProviderFailure("bad_response")
        try:
            chunks = json.loads(raw)["audios"]
            if not isinstance(chunks, list) or not chunks or not all(isinstance(item, str) for item in chunks):
                raise ValueError
            audio = base64.b64decode("".join(chunks), validate=True)
        except (ValueError, KeyError, TypeError, binascii.Error):
            raise ProviderFailure("bad_response") from None
        if len(audio) > policy.MAX_AUDIO_BYTES or not policy.is_wav(audio):
            raise ProviderFailure("bad_response")
        return SpeechAudio(data=audio, content_type="audio/wav", provider=ID)


ADAPTER = SarvamAdapter()
