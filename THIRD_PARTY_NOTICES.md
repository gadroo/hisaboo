# Third-party material

The MIT `LICENSE` at the repository root covers the independently written hisaboo application code and documentation only. It does **not** relicense anything below, which keeps its own terms.

## Vendored browser assets (`web/vendor/`)

Self-hosted, version-pinned copies. Nothing is fetched from a CDN at runtime. File hashes are in `web/vendor/MANIFEST.json` and are checked by `python3 scripts/vendor.py --check`. License texts are in `web/vendor/licenses/`.

| Package | Version | License | Used for |
| --- | --- | --- | --- |
| tesseract.js | 7.0.0 | Apache-2.0 | local OCR worker (`web/vendor/tesseract/`) |
| tesseract.js-core | 7.0.0 | Apache-2.0 | OCR WebAssembly core (`web/vendor/tesseract/core/`) |
| pdfjs-dist (PDF.js) | 6.5.438 | Apache-2.0 | PDF text and page reading (`web/vendor/pdfjs/`) |
| PDF.js bundled codecs: OpenJPEG, JBIG2, qcms | with pdfjs-dist | see `openjpeg.LICENSE`, `jbig2.LICENSE`, `qcms.LICENSE` | image decoding wasm |
| @tesseract.js-data/eng, @tesseract.js-data/hin | 1.0.0 | MIT package; Apache-2.0 tessdata_best | English and Hindi OCR models (`web/vendor/tesseract/lang/`) |

## Synthetic speech examples (`web/samples/`)

`sarvam-aparna_hi_customer.wav` and `sarvam-shubh_hi_customer.wav` are **synthetic, machine-generated speech** produced with the Sarvam AI text-to-speech service (`bulbul:v4-flash`, speakers `aparna_hi_customer` and `shubh_hi_customer`) from a made-up sentence. They are not recordings of a person, testimonials or evidence of real use. Sarvam AI is credited as the provider; use of the generated audio is subject to Sarvam AI's terms.

## Optional services (not bundled)

Sarvam AI and OpenAI speech APIs are used only if the operator supplies a key. Their terms and pricing apply to that use.
