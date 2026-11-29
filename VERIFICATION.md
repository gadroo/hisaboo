# hisaboo verification

This is a local build, not a production-ready financial service. Each gate below is reported separately.

## Automated checks (re-run with `npm test`, `npm run check`, `python3 verify.py`)

- Node: 175 tests pass on the final source (the original wage tests plus merchant book, import, numbering, voice and provider-binding tests). Recorder, MediaRecorder and fetch are simulated in these tests.
- Python: 57 tests pass against a local provider stub (simulated transport): keyless routes, same-origin/Host checks, body/upload bounds, container sniffing, malformed uploads, sanitized provider errors, rate limits, redirect refusal, env parsing, TLS verification stays on, nothing written to disk.
- `python3 verify.py`: syntax, a fresh keyless start (no `.env`) serving the app and `/api/voice/status` reporting `configured: false`.

## Hosted voice: live integration (2026-11-29, generated audio, real Sarvam)

Run through hisaboo's own routes (`/api/voice/synthesize`, `/api/voice/transcribe`), budget 3 TTS + 3 STT, counter outside the repo. Receipts were kept by the author outside this repository.

- First synthesis call failed locally with `upstream_unreachable` (this Python had no CA bundle). Fixed by `tls_context()` (verification still on). That call counted against the budget.
- TTS `bulbul:v4-flash` / `aparna_hi_customer`: HTTP 200, `audio/wav`, 22.05 kHz mono, 4.56 s, 201,140 bytes. Second voice `shubh_hi_customer`: 200, 3.44 s, 151,748 bytes.
- STT `saaras:v4` on the generated WAV: HTTP 200, `hi-IN`, transcript `रमेश के यहाँ 3 दिन काम किया, 700 रोज़, आज 1000 मिले।`; the interpreter produced employer रमेश, 3 days, ₹700, ₹1000 received (a draft; nothing saved).
- Chrome fake-device recording (WebM/Opus, a beep, not speech) was accepted by the provider and returned an empty transcript; the app showed "Nothing could be heard clearly" and saved nothing.

This is NOT a real-human microphone, accent or noise test, and says nothing about voice quality.

## Isolated browser (headless Chrome, throwaway profile, fake media device)

- Keyless server: 16 UI-flow checks pass (simulated recognition events), plus no "Apna Hisaab" text, empty start, spoken replies off by default, hosted option disabled with an explanation.
- Keyed server: no microphone before the privacy checkbox; disclosure names Sarvam; recording state visible; cancel does not upload and releases the track; finish uploads to the same-origin route and releases the track; transcription never saves; voice sample failure leaves "Use this voice" locked and writes nothing.
- The microphone permission prompt was auto-accepted by Chrome's fake-UI flag in the disposable profile. A real person granting a real microphone is still untested.

## Docker Compose (2026-11-29)

Docker passed a real build, keyless startup and 46 HTTP assertions on Debian 13 ARM64. The evidence is `docs/container-verification.json`, bound to the tested source commit. This was an isolated local Docker test, not a claimed CI run. Both app pages and checked assets matched the frozen source bytes. No `.env` or non-empty provider key was present.

## Still unverified

- Real human microphone recording, accents and noise.
- Hindi voice quality/accent approval: the synthetic samples in `web/samples/` need a human listener.
- Physical-device layout; only viewport sizes were exercised in browser.
- hosted `ogg` and `mp4` uploads against the real provider (WAV and WebM were exercised live; the others only against the stub).

## Second fix pass (review-2): provider binding, numbering, imports, voice preference

Run serially on the committed tree (logs were kept outside this repository):

- Node 175 pass, Python 57 pass, `npm run check` and `python3 verify.py` (keyless start) pass, `scripts/vendor.py --check` ok (21 files).
- Browser (headless Chrome for Testing, fake microphone, DUMMY provider keys, no live provider call): `business-e2e` 24/24, `business-voice` 11/11, new `provider-binding` 9/9. `provider-binding` drives real wage and business pages against the real `run.py` and restarts it with a different STT/TTS provider while the pages (and a recording) stay open: the request names the consented provider, the server answers 409, nothing is retried or sent to the new vendor, consent / spoken replies are withdrawn. It also covers the legacy-voice migration read by both pages, the crafted-backup restore through the real restore UI, repeated unreferenced import rows, and two real tabs over one IndexedDB.
- Transcribe requests that would have reached a provider are answered inside the page; the provider-mismatch guard fires before any upstream call. This does not prove provider behaviour, a person speaking, or microphone permission.
- Still not verified: a real human microphone/voice listening check and any live call to the alternate (OpenAI) provider. The wage-page injected UI script (`tests/browser-flow.js`) was not re-run; the wage hosted-voice flows are covered by `provider-binding` instead. Docker was verified separately after this code-review checkpoint, as recorded above.
