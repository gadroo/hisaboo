# hisaboo: private wage notebook (original wage-notebook brief)

> Historical design brief for the first, wage-notebook part of hisaboo. The product now also includes the merchant business book (see `README.md`, `DOMAIN.md`). The acceptance checks below remain in force for the wage notebook. The scope sentences below describe the original brief's constraints, not the repository's current state.

## Approved scope

A private, worker-controlled wage notebook for one person, with Hindi/Hinglish and English input. Speak a work/payment entry, inspect the recognized details, explicitly confirm saving, correct a saved entry, ask an employer-specific balance, and download a personal statement. The product name is hisaboo.

The user approved proceeding with this direction. The original brief did not itself authorize paid services, payment processing or deployment; none are included in this repository.

## Acceptance checks

1. A fresh launch starts empty. No fabricated worker records or pre-saved demonstration transactions.
2. A clearly labelled example may populate an unsaved draft, never save it automatically.
3. Entering a work/payment account produces a reviewable draft. Ambiguous or missing critical fields must be corrected before confirmation.
4. Money is calculated deterministically in integer paise. The language parser cannot invent legal entitlements, employer identity, rates or verified payment evidence.
5. A record is saved only after explicit confirmation. Repeated activation must not save the same operation twice.
6. A correction targets an identified record and is confirmed before becoming persistent. Keep an audit trail; do not silently change another employer's balance.
7. Saving failure preserves the draft and never announces success.
8. A refresh restores confirmed personal entries. State the consequences of shared devices and browser-data deletion.
9. An employer balance is computed only from saved work/payment records. Overpayments must not be displayed as a debt owed to the worker.
10. A statement is labelled a personal record, not an official wage slip or independent proof.
11. Voice input is genuinely connected to available browser/provider recognition, with clear capability, permission, silence and network error handling. Typed input is an honest fallback, not evidence that microphone recognition passed.
12. Listening and speech playback cannot run over one another. Stop must release recognition or cancel playback.
13. Voice privacy is disclosed. Local record storage does not establish that speech recognition runs offline.
14. The running UI is checked at phone and desktop sizes, and core flows are exercised through the interface as well as automated domain tests.
15. Main screen startup must need no API key or .env file. Include container startup files, but do not claim Docker execution until a real Docker runtime is available and exercised.

## Current environment constraints

Verified on 28 November 2026: macOS arm64; Python 3.12.8; Node 20.15.1. Docker CLI, Docker Desktop and OrbStack are absent. FastAPI and Playwright are not installed in the default Python interpreter. Browser recognition and synthesis APIs are exposed, but a real microphone round trip and native Hindi voice availability remain unverified.

## Test utterances to cover

- "Ramesh ke yahan teen din kaam kiya, saat sau roz. Aaj ek hazaar mile."
- "रमेश के यहाँ तीन दिन काम किया, सात सौ रोज। आज एक हजार मिले।"
- "Worked 3 days for Ramesh at 700 per day. Received 1000."
- "Ramesh paid me 1200 today."
- "Ramesh se kitna lena baaki hai?"
- A selected-record correction: "Nahi, 1000 nahi, 1200 mile the."
- Uncertain or unsupported amount, mixed employer names, missing rate, silence, denied microphone, failed storage and repeated confirmation.

These are proposed test inputs, not evidence that speech recognition or parsing has passed.
