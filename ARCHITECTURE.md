# Architecture and implementation contract

## Decision

Use a static, browser-owned notebook served by the existing Python standard-library server. IndexedDB owns the private event journal. No worker records are sent to an application server, and deploying the UI later does not create a shared worker database.

Considered shapes: browser-local storage, a Python loopback JSON ledger, and a browser IndexedDB journal. Three sketches and one cross-judge ran on the configured economical gpt-6-luna worker route. They are same-model perspectives, not independent-model convergence. The resolver's fable/opus/sonnet aliases did not resolve for its Hermes adapter; those aliases do not establish that the underlying services are unavailable.

The judge preferred the Python ledger for centralized validation. I chose the browser-owned shape because a future publicly served version should not silently become a shared sensitive-data server. Graft IndexedDB atomic transactions and revision checks from candidate 3, and failure-preserving drafts from candidate 1. Prove those properties in domain and real-browser tests rather than assuming client storage is reliable. Browser data is not encrypted or guaranteed backed up.

## Domain and UI contract

`web/core.js` owns validation, calculations, confirmation, append-only correction history, storage and exports. `web/parser.js` interprets only supported text patterns conservatively and never saves. `web/speech.js` owns microphone/playback lifecycle and cannot write a record. `web/app.js` renders, binds explicit review/confirmation and calls the domain API. There is one writer for each piece of business state.

Draft fields:

- `id`: stable operation ID, used for retry deduplication.
- `targetId`: saved record being corrected, or null for a new record.
- `baseRevision`: revision observed when editing, zero for new records.
- `kind`: `work` or `payment`.
- `employer`: the user-confirmed label; do not silently merge Hindi/Latin spellings.
- `date`: date of the personal notebook entry, visibly labelled as such. It does not establish that a multi-day job happened on a single date.
- `days`, `rate`, `received`: editable decimal strings in days/rupees; missing payment information must not be guessed as zero.
- `note`, `transcript`: the person's own account, not independent verification.

Work records may include a payment reported in the same utterance; this does not allocate that payment to a particular legal obligation. Standalone payment entries are supported. Work amounts are computed in integer paise from user-confirmed days and rate; support half-day units and round fractional paise upward at the half-paise boundary. Balances are recorded work minus recorded receipts, not legal debt determinations. A negative net is labelled an advance/overpayment in the notebook.

A confirmation appends one complete snapshot event with `recordId`, `eventId`, `revision`, `previousRevision`, `createdAt` and validated `data`. Atomic storage checks operation IDs and the latest revision. Corrections supersede the targeted record for balances while preserving its prior revisions in history. Failed writes do not change the visible saved ledger or discard the draft.

## Public JavaScript surface

- `newDraft(overrides = {})`
- `previewDraft(draft) -> { valid, errors, record }`
- `parseRupees(text) -> integerPaise`, rejecting ambiguous/unsafe values.
- `formatMoney(paise)` and `spokenMoney(paise, language)`
- `openNotebook() -> Promise<Notebook>`
- `Notebook.records()`, `Notebook.balances()`, `Notebook.history(recordId)`
- `Notebook.commit(draft, { confirmed: true }) -> { record, duplicate }`
- `Notebook.edit(record) -> draft with a new operation ID and base revision`
- `Notebook.statement(employer = '') -> CSV string`
- `Notebook.backup() -> versioned JSON string`
- `interpret(text, { draft = null, employers = [] } = {}) -> { intent, patch, employer, warnings }`

## Voice boundary

`web/speech.js` owns browser recognition and spoken-reply policy (off by default); `web/recorder.js` owns hosted capture (getUserMedia + MediaRecorder with generation guards, a 25 s cap, cancellation and track release); `web/voice-client.js` plays hosted audio. None can write a record. `run.py` serves the static app and, through `voice_proxy.py`, two optional routes that forward one bounded recording or phrase to fixed Sarvam endpoints and persist nothing. The ledger is never sent anywhere. Typed review stays available and no hosted path saves anything: a transcript only fills the editable draft.

No claim of general Hindi/Hinglish accuracy or real-microphone success is justified by typed, mocked or generated-audio tests. Do not silently replace a missing Hindi voice with an unrelated English voice, and never use the rejected "Lekha" voice. No payment or publication happens by speaking to this app.
