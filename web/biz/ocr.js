// Local bill-image OCR: Tesseract.js (Apache-2.0) running in this browser from self-hosted, checksummed files in
// /vendor/tesseract. The image never leaves the device. This module returns RAW text and per-line confidence only;
// it cannot save anything. Quality on arbitrary photos is limited and is shown to the person, never hidden.
export const OCR_LIMITS = { maxBytes: 12 * 1024 * 1024, maxEdge: 4200, minEdge: 24, maxPixels: 16_000_000, maxDecodePixels: 50_000_000, timeoutMs: 180_000, maxChars: 20_000 };
export const OCR_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/bmp'];
export const OCR_LANGUAGES = [
  { id: 'eng', label: 'English (Latin script)', files: ['eng'] },
  { id: 'hin+eng', label: 'Hindi (Devanagari) + English', files: ['hin', 'eng'] },
];
const BASE = new URL('../vendor/tesseract/', import.meta.url);
export class OcrError extends Error { constructor(code, message) { super(message); this.code = code; } }

let busy = false;
let enginePromise = null;
const loadEngine = () => (enginePromise ||= import('../vendor/tesseract/tesseract.esm.min.js').catch(error => { enginePromise = null; throw new OcrError('engine-missing', `The local OCR engine could not be loaded (${error.message}).`); }));

export function sniffImage(bytes) {
  const b = bytes;
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
  if (b.length > 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  return '';
}

// Width/height read from the file header alone, so an oversized image is refused BEFORE the browser decodes it.
// Returns null when the header cannot be parsed (the caller refuses the file).
export function imageDimensions(bytes) {
  const type = sniffImage(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = n => bytes.length >= n;
  try {
    if (type === 'image/png') return has(24) ? { width: view.getUint32(16), height: view.getUint32(20) } : null;
    if (type === 'image/bmp') return has(26) ? { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) } : null;
    if (type === 'image/webp') {
      const kind = String.fromCharCode(...bytes.slice(12, 16));
      if (kind === 'VP8X' && has(30)) return { width: 1 + (bytes[24] | bytes[25] << 8 | bytes[26] << 16), height: 1 + (bytes[27] | bytes[28] << 8 | bytes[29] << 16) };
      if (kind === 'VP8L' && has(25)) { const bits = view.getUint32(21, true); return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }; }
      if (kind === 'VP8 ' && has(30)) return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      return null;
    }
    if (type === 'image/jpeg') {
      let at = 2;
      while (at + 9 < bytes.length) {
        if (bytes[at] !== 0xff) { at += 1; continue; }
        const marker = bytes[at + 1];
        if (marker === 0xff) { at += 1; continue; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
        const length = view.getUint16(at + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
        at += 2 + length;
      }
    }
  } catch { /* fall through */ }
  return null;
}

// Decode with the browser, apply rotation (0/90/180/270, clockwise) and cap the size. Returns a canvas.
export async function prepareImage(bytes, { rotate = 0 } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new OcrError('bad-input', 'Choose an image file.');
  if (bytes.length > OCR_LIMITS.maxBytes) throw new OcrError('too-large', 'This image is larger than 12 MB. Use a smaller photo.');
  const type = sniffImage(bytes);
  if (!type) throw new OcrError('unsupported-type', 'Only PNG, JPEG, WebP or BMP images can be read. For a PDF use the PDF option.');
  if (![0, 90, 180, 270].includes(rotate)) throw new OcrError('bad-rotation', 'Rotation must be 0, 90, 180 or 270 degrees.');
  const size = imageDimensions(bytes);
  if (!size || !size.width || !size.height) throw new OcrError('undecodable', 'This image could not be opened. It may be damaged.');
  if (size.width * size.height > OCR_LIMITS.maxDecodePixels) throw new OcrError('too-large', 'This image has too many pixels. Use a smaller photo.');
  let bitmap;
  try { bitmap = await createImageBitmap(new Blob([bytes], { type }), { imageOrientation: 'from-image' }); }
  catch { throw new OcrError('undecodable', 'This image could not be opened. It may be damaged.'); }
  try {
    if (bitmap.width < OCR_LIMITS.minEdge || bitmap.height < OCR_LIMITS.minEdge) throw new OcrError('too-small', 'This image is too small to contain readable text.');
    if (bitmap.width * bitmap.height > OCR_LIMITS.maxPixels * 4) throw new OcrError('too-large', 'This image has too many pixels. Use a smaller photo.');
    let scale = Math.min(1, OCR_LIMITS.maxEdge / Math.max(bitmap.width, bitmap.height), Math.sqrt(OCR_LIMITS.maxPixels / (bitmap.width * bitmap.height)));
    const [w, h] = [Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale))];
    const turned = rotate === 90 || rotate === 270;
    const canvas = document.createElement('canvas');
    canvas.width = turned ? h : w; canvas.height = turned ? w : h;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height); // transparent PNGs become black text on white
    context.translate(canvas.width / 2, canvas.height / 2);
    context.rotate((rotate * Math.PI) / 180);
    context.drawImage(bitmap, -w / 2, -h / 2, w, h);
    return canvas;
  } finally { bitmap.close?.(); }
}

// canvas → { text, confidence (0-100), lines:[{text, confidence}] }. One OCR job at a time; the worker is released afterwards (8 GB machines).
export async function recognizeCanvas(canvas, { language = 'hin+eng', onProgress = () => {}, signal = null } = {}) {
  const lang = OCR_LANGUAGES.find(item => item.id === language);
  if (!lang) throw new OcrError('bad-language', 'Choose English or Hindi + English.');
  if (busy) throw new OcrError('busy', 'A scan is already running. Wait for it to finish or cancel it.');
  busy = true;
  let worker = null;
  let timer = null;
  let cancelled = false;
  const stop = () => { cancelled = true; worker?.terminate(); };
  signal?.addEventListener('abort', stop, { once: true }); // registered before the slow engine load so an early cancel is not missed
  try {
    if (signal?.aborted) stop();
    const Tesseract = await loadEngine();
    if (cancelled) throw new OcrError('cancelled', 'The scan was cancelled. Nothing was kept.');
    const create = Tesseract.createWorker || Tesseract.default?.createWorker;
    worker = await create(lang.id, 1, {
      workerPath: new URL('worker.min.js', BASE).href, corePath: new URL('core', BASE).href, langPath: new URL('lang', BASE).href.replace(/\/$/, ''),
      workerBlobURL: false, gzip: true, cacheMethod: 'none',
      logger: message => { if (message?.status) onProgress({ status: String(message.status), progress: Number(message.progress) || 0 }); },
    });
    if (cancelled) throw new OcrError('cancelled', 'The scan was cancelled. Nothing was kept.');
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { stop(); reject(new OcrError('timeout', 'Reading this image took too long and was stopped.')); }, OCR_LIMITS.timeoutMs); });
    const { data } = await Promise.race([worker.recognize(canvas, {}, { text: true, blocks: true }), deadline]);
    if (cancelled) throw new OcrError('cancelled', 'The scan was cancelled. Nothing was kept.');
    const lines = [];
    for (const block of data.blocks || []) for (const paragraph of block.paragraphs || []) for (const line of paragraph.lines || []) lines.push({ text: String(line.text || '').trim(), confidence: Math.round(line.confidence ?? 0) });
    return { text: String(data.text || '').slice(0, OCR_LIMITS.maxChars), confidence: Math.round(data.confidence ?? 0), lines: lines.filter(line => line.text), engine: 'tesseract.js 7.0.0 (local, LSTM)', language: lang.id };
  } catch (error) {
    if (error instanceof OcrError) throw error;
    if (cancelled) throw new OcrError('cancelled', 'The scan was cancelled. Nothing was kept.');
    throw new OcrError('failed', `The image could not be read (${String(error?.message || error).slice(0, 120)}).`);
  } finally {
    clearTimeout(timer);
    busy = false;
    try { await worker?.terminate(); } catch { /* already gone */ }
  }
}

export async function scanImage(bytes, options = {}) { return recognizeCanvas(await prepareImage(bytes, options), options); }
export const ocrBusy = () => busy;
