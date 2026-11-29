# Voice provider notes (Sarvam)

Read 2026-11-29 from primary documentation. Provider pages change; re-check them before relying on these notes.
Names below are copied from those pages, not from memory.

## Speech to text — https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/rest-api
- `POST https://api.sarvam.ai/speech-to-text`, `multipart/form-data`, header `api-subscription-key`.
- Model `saaras:v4` ("always set `model="saaras:v4"`"; v3 is legacy; `/speech-to-text-translate` is deprecated).
- `mode`: `transcribe` (default, original language), `translate`, `verbatim`, `translit`, `codemix`. hisaboo uses `transcribe` so speech is never translated.
- `language_code`: BCP-47 (`hi-IN`, `en-IN`, ...); `unknown` or omitted = auto-detect (language-codes page). hisaboo offers `hi-IN`, `en-IN`, `unknown`.
- REST limit: 30 s per request. Formats: WAV, MP3, AAC, FLAC, OGG/Opus, M4A/MP4, AIFF, AMR, WMA, WebM. hisaboo records WebM/Opus, OGG/Opus or MP4 per browser support and the server checks the bytes match the declared container.
- Response: `request_id`, `transcript`, `language_code`, `language_probability`. Errors: 400 `invalid_request_error`, 403 `invalid_api_key_error`.

## Text to speech — https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/rest-api and /voices
- `POST https://api.sarvam.ai/text-to-speech`, JSON `{text, language_code, model, speaker, pace, speech_sample_rate, output_audio_codec}`; response JSON `audios` (base64).
- Models `bulbul:v4-flash` and `bulbul:v3`. Speakers used (all listed in the voices catalog): `aparna_hi_customer`, `shubh_hi_customer`, `simran_hi_conversation`, `ritu_hi_conversation`, `roopa_hi_conversational`, `kavya_hi_conversational`, `ishita_hi_numbers`, `simran_en_customer`, `aparna_en_companion` (v4-flash); `priya`, `shubh` (v3).
- A listing is not a quality claim. No voice is active until a person has heard its sample.

## Local findings
- Some Python builds ship without a CA bundle; `voice_proxy.tls_context()` keeps verification on and falls back to the OS bundle.
