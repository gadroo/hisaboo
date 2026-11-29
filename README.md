# hisaboo

hisaboo keeps a worker's wage notebook and a small merchant's business book in the browser. Speak or type an entry, check the draft, then confirm it. The two books have separate journals. An employer balance never becomes a customer or supplier balance.

## Live demo

- Wage notebook: [hisaboo.vercel.app](https://hisaboo.vercel.app/)
- Business book: [hisaboo.vercel.app/business.html](https://hisaboo.vercel.app/business.html)

The demo runs the application's Docker container on Vercel's Hobby plan. No paid speech-provider keys are loaded. Hosted transcription and spoken replies are explicitly disabled; browser recognition remains a separate, user-selected option and is not a verified human-microphone test.

Records still belong to this browser and origin, not a cloud account. The live site does not share records with localhost. Export your own backups before clearing browser data.

### Deploy your own copy on Vercel

`vercel.json` selects the Container preset. Set `HOST=0.0.0.0`, `PORT=8040`, and `HISABOO_ALLOWED_HOSTS` to your own production hostname. Set both `HISABOO_STT_PROVIDER=none` and `HISABOO_TTS_PROVIDER=none` for a public keyless demo. Do not load paid provider keys into an unauthenticated public deployment. Then use `vercel deploy --prod` in the project directory.

The published demo passed the 24 business-browser checks against its real HTTPS origin, including sales, payments, stock conflicts, backup/restore, invoice printing, local image OCR and PDF imports. These checks use disposable browser records; they do not establish real speech recognition or arbitrary-photo OCR accuracy.

## Run locally

Use Python 3.12 and a modern browser. The application needs no Python packages, Node installation, account, or API key to start.

```sh
python3 run.py
```

Open `http://127.0.0.1:8040` for the wage notebook or `http://127.0.0.1:8040/business.html` for the business book. The mode links switch between them. Keep the same browser profile and origin to find saved records. A different hostname or port has different browser storage.

## Use the wage notebook

Enter an employer, days worked, daily rate, and money received. Review the amounts before saving. Corrections preserve earlier revisions. Statements show recorded earnings, receipts, and the remaining balance or advance.

Try `Ramesh ke yahan teen din kaam kiya, saat sau roz. Aaj ek hazaar mile.` or `Worked 3 days for Ramesh at 700 per day. Received 1000.` These words create an editable draft, not a saved fact. Select a particular saved entry before correcting it.

This is a personal record, not employer payroll, an official wage slip, or proof of payment. A multi-day entry does not establish when each day's work happened.

## Use the business book

- Set the business profile and invoice prefix. Add customers, suppliers, or parties with both roles. Their customer and supplier accounts remain separate.
- Add items, units, prices, and opening stock. Record stock adjustments with their reasons.
- Draft sales invoices and purchase bills with quantities, rates, discounts, tax, and money paid or received now. Confirm the reviewed document to post its stock and account effects together.
- Record receipts and supplier payments. Allocate payments to documents and keep excess money as an advance. Corrections retain history. Voiding a paid sale reverses the goods, not an invented cash refund.
- View summaries, party statements, and safe CSV exports. Open an invoice's print view and use the browser's Save as PDF.
- Import CSV with column mapping and a review step. Restore the business JSON backup, or inspect a PDF's text and scanned pages before importing. Import retries do not add the same rows again.
- Read a bill image with local OCR. Inspect its extracted candidates, warnings, and totals before making a financial entry. OCR never posts a transaction automatically.

Amounts use integer paise and checked fixed-point quantities. Confirmation checks the reviewed draft, operation identity, current revisions, and accounting invariants inside an IndexedDB transaction. Two open tabs cannot both spend the last available stock. Invalid or stale imports fail without a partial write.

The interpreter uses conservative rules for supported Hindi, Hinglish, and English phrases. It is not an open-ended LLM. Unknown amounts and ambiguous text need a correction or form input. Tax calculations are bookkeeping aids, not a claim of statutory invoice compliance.

## Configure speech independently

Typing always works. Hosted speech-to-text and text-to-speech have separate provider settings. Sarvam is the initial provider. The OpenAI adapter has contract tests but no live verification. Browser recognition is a separate user-selected path and may send audio to the browser vendor.

Copy `.env.example` to `.env`, then edit the key locally if you want hosted speech. Never put a real key in source control. The server reads plain `KEY=VALUE` text without executing it. Environment variables take precedence.

```sh
cp .env.example .env
python3 run.py
```

`SARVAM_API_KEY` configures Sarvam. `OPENAI_API_KEY` configures the alternate adapter. `STT_PROVIDER` and `TTS_PROVIDER` select `sarvam` or `openai` independently. The prefixed aliases `HISABOO_STT_PROVIDER` and `HISABOO_TTS_PROVIDER` take precedence over their bare equivalents. See `ARCHITECTURE_EXPANDED.md` and `voice-provider-notes.md` for implementation and provider limits.

The page gets provider names, voices, and capability status from the server registry. A configured key is not proof that a live request works. There is no automatic transfer to another provider on failure.

Read the disclosure and give consent before recording. A hosted recording lasts at most 25 seconds and has a 2 MiB upload limit. Cancel releases the microphone. Recognition only fills the draft. If the server changes providers while the page stays open, the old request is refused. The page refreshes its disclosure and requires fresh consent instead of retrying with another vendor.

Spoken replies start **off**. Choosing a voice does not enable them. Audition a voice before selecting it. Business settings include two labelled, prerecorded examples that need no provider request. The wage-page hosted audition makes a synthesis request. No person has approved Hindi voice quality or human-microphone performance yet.

**Do not expose this server publicly with a paid key loaded.** Voice routes have no user authentication. Keep the native server on loopback. The Compose configuration publishes only `127.0.0.1:8040`.

## Understand what leaves the browser

Wages, parties, inventory, journal entries, imports, and locally processed bill images stay in browser storage. Vendored Tesseract and PDF.js run locally without a CDN. Hosted transcription sends the consented recording through the Python server to the configured provider. Hosted replies send the sentence being spoken, which can include names and amounts. Provider keys stay on the server.

IndexedDB is **not encrypted or cloud backup**. A person sharing the browser profile can access the records. Clearing site data or using private browsing can lose them. Export business backups and statements yourself. The wage notebook also exports its journal, but does not have the business book's restore workflow. Downloaded files contain private information.

## Run the checks

Development tests need Node 20 or later and Python 3.12. Runtime does not need Node.

```sh
npm test
npm run check
python3 scripts/vendor.py --check
python3 verify.py
```

The final application source passed 175 Node tests and 57 Python tests. The author also ran three serial browser suites: business operations 24 checks, voice flow 11 checks, and provider binding with import regressions 9 checks. `verify.py` checks a clean keyless startup and first-party JavaScript syntax. The vendor check verifies the 21 files in the asset manifest.

### Optional browser tests

The three browser suites drive a real Chrome/Chromium through `puppeteer-core`. They are optional; `npm test` and the container check do not need them. The optional CI template does not run browser tests.

```sh
npm ci                        # installs the pinned dev dependency puppeteer-core 24.43.1 (no browser download)
export CHROME_BIN="/path/to/chrome-or-chromium"   # optional if Chrome is in a standard location
```

- Browser: `CHROME_BIN` if set, otherwise a standard Chrome/Chromium location for macOS, Linux or Windows. The helper stops with a clear error if none exists.
- puppeteer-core: resolved from `node_modules`, or from `PUPPETEER_CORE` (an absolute path to the `puppeteer-core` ES module file) if you set it.
- Set `TMPDIR` to a writable scratch directory and `ARTIFACT_DIR` to a directory for receipts. Run the suites one at a time; a lock file refuses a second concurrent run.

```sh
node tests/browser/business-e2e.mjs
node tests/browser/business-voice.mjs
node tests/browser/provider-binding.mjs
```

These tests use disposable browser profiles. Their microphone and transcript inputs are simulated. They test actual IndexedDB, local OCR of a synthetic English invoice, text and scanned PDF imports, print-to-PDF, persistence, and provider-switch refusal. They do not establish arbitrary-photo OCR accuracy, Hindi OCR accuracy, or real speech recognition quality. `VERIFICATION.md` records the remaining checks.

## Run with Docker

With a Docker runtime (Compose v2) installed, run:

```sh
docker compose up --build
```

No key is required for keyless startup. Compose forwards optional provider keys and separate STT and TTS settings at runtime. The Dockerfile includes the speech package and vendored browser assets.

Then open `http://127.0.0.1:8040` (wage notebook) or `http://127.0.0.1:8040/business.html`. `curl -s http://127.0.0.1:8040/api/voice/status` should report `"configured":false` until you supply a provider key.

**Container verified:** The published application was built and started with real Docker Compose on Debian 13 ARM64, with no `.env` or provider keys. Both app pages and checked assets passed 46 HTTP assertions. See `docs/container-verification.json` for the tested source commit and environment. `verify.py` alone is not the Docker gate. An optional GitHub Actions template is provided at `ci/github-actions.yml`; no unexecuted Actions result is claimed. Still unverified: human microphone and Hindi voice approval, live alternate-provider (OpenAI) behaviour, and wider OCR accuracy. Hosted speech is optional and unconfigured by default.

## Licence and credits

Application code and documentation: MIT, copyright (c) 2026 Aryan Gadroo (`LICENSE`). Vendored Tesseract.js, PDF.js and OCR language data keep their own licences (`THIRD_PARTY_NOTICES.md`, `web/vendor/licenses/`). The two example voice clips in `web/samples/` are synthetic speech generated with Sarvam AI's text-to-speech; they are not recordings of real people.
