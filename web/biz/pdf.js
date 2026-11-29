// PDF → text candidates, locally (pdf.js, Apache-2.0, self-hosted). Pages with a real text layer are read directly; a page
// without text is rendered to a bounded canvas and sent through the local OCR. Strict byte/page/pixel limits apply.
// Output is raw text for the same reviewable bill extractor; nothing here saves anything.
import { recognizeCanvas } from './ocr.js';

export const PDF_LIMITS = { maxBytes: 10 * 1024 * 1024, maxPages: 10, maxOcrPages: 3, maxRenderEdge: 3000, maxChars: 60_000, timeoutMs: 60_000 };
export class PdfError extends Error { constructor(code, message) { super(message); this.code = code; } }
const BASE = new URL('../vendor/pdfjs/', import.meta.url);
let libPromise = null;
const loadLib = () => (libPromise ||= import('../vendor/pdfjs/pdf.min.mjs').then(lib => { lib.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', BASE).href; return lib; }).catch(error => { libPromise = null; throw new PdfError('engine-missing', `The local PDF reader could not be loaded (${error.message}).`); }));

export const isPdf = bytes => bytes.length > 5 && String.fromCharCode(...bytes.slice(0, 5)) === '%PDF-';

// Items → lines by baseline, left to right. Pure; exported for tests.
export function itemsToText(items) {
  const rows = [];
  for (const item of items) {
    if (typeof item.str !== 'string' || !item.transform) continue;
    const y = Math.round(item.transform[5] / 3);
    const row = rows.find(candidate => Math.abs(candidate.y - y) <= 1);
    if (row) row.parts.push({ x: item.transform[4], s: item.str }); else rows.push({ y, parts: [{ x: item.transform[4], s: item.str }] });
  }
  return rows.sort((a, b) => b.y - a.y).map(row => row.parts.sort((a, b) => a.x - b.x).map(part => part.s).join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

export async function readPdf(bytes, { language = 'hin+eng', onProgress = () => {}, signal = null } = {}) {
  if (!(bytes instanceof Uint8Array) || !isPdf(bytes)) throw new PdfError('not-pdf', 'This is not a PDF file.');
  if (bytes.length > PDF_LIMITS.maxBytes) throw new PdfError('too-large', 'This PDF is larger than 10 MB.');
  const lib = await loadLib();
  let task;
  let doc;
  const timer = setTimeout(() => task?.destroy(), PDF_LIMITS.timeoutMs);
  try {
    task = lib.getDocument({ data: bytes.slice(), wasmUrl: new URL('wasm/', BASE).href, iccUrl: new URL('iccs/', BASE).href, isEvalSupported: false, enableXfa: false, disableAutoFetch: true, stopAtErrors: false, maxImageSize: 16_000_000, verbosity: 0 });
    try { doc = await task.promise; }
    catch (error) {
      if (error?.name === 'PasswordException') throw new PdfError('encrypted', 'This PDF is password-protected. Remove the password first; nothing was read.');
      throw new PdfError('corrupt', 'This PDF could not be opened. It may be damaged.');
    }
    if (doc.numPages > PDF_LIMITS.maxPages) throw new PdfError('too-many-pages', `This PDF has ${doc.numPages} pages; the limit is ${PDF_LIMITS.maxPages}. Split it first.`);
    const pages = [];
    let ocrUsed = 0;
    let total = 0;
    for (let number = 1; number <= doc.numPages; number += 1) {
      if (signal?.aborted) throw new PdfError('cancelled', 'Reading was cancelled. Nothing was kept.');
      onProgress({ page: number, pages: doc.numPages });
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      let text = itemsToText(content.items);
      let source = 'text';
      if (text.replace(/\s/g, '').length < 20) {
        if (ocrUsed >= PDF_LIMITS.maxOcrPages) { pages.push({ number, source: 'skipped', text: '', note: `Page ${number} has no text and the scanned-page limit (${PDF_LIMITS.maxOcrPages}) was reached.` }); page.cleanup(); continue; }
        ocrUsed += 1;
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(3, PDF_LIMITS.maxRenderEdge / Math.max(base.width, base.height));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: context, viewport, canvas }).promise;
        const result = await recognizeCanvas(canvas, { language, signal, onProgress: p => onProgress({ page: number, pages: doc.numPages, ocr: p }) });
        text = result.text; source = 'ocr';
        pages.push({ number, source, text, confidence: result.confidence, lines: result.lines });
      } else pages.push({ number, source, text });
      total += text.length;
      page.cleanup();
      if (total > PDF_LIMITS.maxChars) throw new PdfError('too-much-text', 'This PDF has more text than can be reviewed safely. Split it first.');
    }
    return { pages, text: pages.map(item => item.text).filter(Boolean).join('\n\n'), pageCount: doc.numPages, engine: 'pdf.js 6.5.438 (local)' };
  } finally {
    clearTimeout(timer);
    try { await doc?.destroy(); } catch { /* ignore */ }
    try { await task?.destroy(); } catch { /* ignore */ }
  }
}
