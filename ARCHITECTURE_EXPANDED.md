# hisaboo expanded architecture (phase 2)

Chosen shape: **bounded wage + business contexts** with shared identical primitives (money text, CSV cell escaping,
speech session). Grafted from the competing design: preview digest bound to confirm; registry-derived allowlists,
env keys and status; legacy voice preference migration. Both designs were same-model perspectives, not consensus.

## Web modules (plain ES modules, no build)
| module | owns |
|---|---|
| `core.js`, `parser.js` | wage journal/parser — behaviour unchanged |
| `money.js` | paise/qty3/bp parsing, BigInt rounding, formatting, number words, CSV cell escaping |
| `biz/calc.js` | pure line/document maths |
| `biz/journal.js` | entry validation, revision chain, projections (stock, positions, outstanding) |
| `biz/store.js` | `MemoryBizStore`, `IndexedBizStore`: one atomic `transact(fn)` |
| `biz/book.js` | `BusinessBook`: drafts, preview+digest, confirm, void, backup/restore, summaries |
| `biz/statements.js`, `print.js` | party statements (safe CSV), printable invoice DOM |
| `biz/csv.js`, `import.js` | bounded RFC-4180 reader, column mapping, validated import plans |
| `biz/bill-extract.js` | pure text → draft *candidates* with provenance/mismatch warnings |
| `biz/ocr.js`, `pdf.js` | local Tesseract.js / pdf.js wrappers (lazy, single-flight, bounded) |
| `biz/intent.js` | Hindi/Hinglish/English business statements → proposals |
| `biz/voice-flow.js` | one-question-at-a-time dialogue over a draft; confirm only against the displayed digest |
| `speech-session.js` | neutral capture/transcribe/speak controller with context-generation guards, used by both modes |
| `speech.js`, `recorder.js`, `voice-client.js` | browser recognition/playback, MediaRecorder, same-origin client (provider-neutral) |
| `app.js` (wage), `biz-app.js` | screens; the mode switch cancels capture/playback |

## Server (Python stdlib)
```
speech/contracts.py   AudioClip, Transcript, SpeechAudio, Voice, Capability, ProviderFailure, VoiceError
speech/policy.py      bounds, RateLimiter, origin check, TLS/no-redirect transport, upload sniffing, status→error mapping, multipart
speech/adapters/sarvam.py   saaras/bulbul ids, api-subscription-key, multipart+JSON wire format   (live-verified earlier, before the OpenAI adapter and business book were added)
speech/adapters/openai.py   gpt-transcribe + gpt-4o-mini-tts REST wire format                       (contract-stub only)
speech/registry.py    ADAPTERS tuple, config (HISABOO_STT_PROVIDER / HISABOO_TTS_PROVIDER; bare STT_PROVIDER / TTS_PROVIDER also accepted, prefixed wins), SpeechRouter
voice_proxy.py        compatibility facade (legacy names/VoiceService) over the above
run.py                static server + /api/voice/{status,transcribe,synthesize}
```
* STT and TTS are chosen **independently by server config**. A request may name a provider only to be validated; a mismatch is refused, never rerouted.
* The router calls exactly one adapter per request: no fan-out, no vendor fallback. The only fallback is browser recognition/playback, chosen by the person with its own disclosure.
* UI provider/voice lists, disclosures, host allowlist and `ENV_KEYS` all derive from the adapter descriptors. Unconfigured providers appear with `configured:false`, a reason and no voices.
* Secrets: keys exist only in the server process; status, errors and logs never include them.
* OpenAI facts (checked 2026-11-29 against developers.openai.com): `POST /v1/audio/transcriptions` (`gpt-transcribe`, `languages[]`, JSON `{text, languages:[{code}]}`), `POST /v1/audio/speech` (`gpt-4o-mini-tts`, deprecated, shutdown 2027-01-06, replacement is the Realtime API which is **not** implemented). Notes in `research/` of the artifact parent.

## Local OCR / PDF
Vendored, pinned, checksummed in `web/vendor/MANIFEST.json`: tesseract.js 7.0.0 + tesseract.js-core 7.0.0 (Apache-2.0),
traineddata `4.0.0_best_int` eng+hin (MIT package, Apache-2.0 data), pdfjs-dist 6.5.438 (Apache-2.0). CSP allows only
`'wasm-unsafe-eval'` for script and `worker-src 'self'`; no CDN, no remote fetch. Bills never leave the browser.

## Privacy
Ledger, parties, items and files stay in the browser (IndexedDB is not encrypted and not a backup). The only data sent
out is a consented short recording (STT) or short reply text (TTS), through this server to the one configured provider.

## Verification receipts (what was actually run)
* Author rerun on the final reviewed application source: `npm test` passes 175 Node and 57 Python tests. `python3 scripts/vendor.py --check` verifies the 21 vendored files against MANIFEST sha256. `python3 verify.py` passes its local checks. Docker execution and a real human microphone/voice audition remain unexercised.
* `tests/browser/business-e2e.mjs` passes 24 checks, `tests/browser/business-voice.mjs` passes 11, and `tests/browser/provider-binding.mjs` passes 9. The author reran all three serially in real Chrome for Testing with throwaway profiles and disposable IndexedDB names. Voice uses Chrome's fake mic and intercepted transcripts, not a person speaking.
* One live Sarvam STT call through `/api/voice/transcribe` using the bundled synthetic Hindi sample returned HTTP 200 (sarvam, saaras:v4). It is not a human-microphone test. The author's automated live-call budget for this build was used up; the repository does not depend on further live calls.
* OpenAI adapters are contract-stub verified only (no credentials); their TTS REST models are documented by OpenAI as deprecated (shutdown 2027-01-06).

## Provider identity travels with every request (review-2)
* Each hosted recording captures, when it starts, the provider id the shown consent named and sends it (`/api/voice/transcribe?provider=`). Each spoken reply sends the provider id its voice was chosen for (`provider` in the synthesize body). A request with no provider id is refused in the browser.
* The server's `provider_not_active` 409 is handled, never retried: the page refreshes `/api/voice/status`, withdraws the transcription consent (or turns spoken replies off and forgets the voice choice), and says nothing was sent. Sending again needs a fresh tick naming the new provider.
* `web/voice-pref.js` is the single per-provider voice-preference boundary used by the wage notebook and the business book. A phase-1 value under the bare key is migrated once, only to the Sarvam-scoped key and only if Sarvam lists that voice; it is never assigned to another provider.
