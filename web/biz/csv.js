// Bounded RFC-4180 reader: quoted fields, doubled quotes, embedded delimiters and newlines, CRLF/LF/CR,
// BOM and delimiter detection. It never splits on commas naively and never evaluates anything.
export const LIMITS = { maxBytes: 2 * 1024 * 1024, maxRows: 5000, maxCols: 50, maxCell: 1000 };

export function decodeText(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error('This looks like an Excel (.xlsx) or zip file. Export it as CSV first; spreadsheets are not read directly.');
  if (bytes.length >= 5 && String.fromCharCode(...bytes.slice(0, 5)) === '%PDF-') throw new Error('This is a PDF. Use “Scan or import a bill” for PDFs.');
  let warning = '';
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('windows-1252').decode(bytes); warning = 'The file is not UTF-8; it was read as Windows-1252. Check that names look right.'; }
  return { text: text.replace(/^﻿/, ''), warning };
}

function detectDelimiter(text) {
  const head = text.slice(0, 4096);
  let quoted = false; const counts = { ',': 0, ';': 0, '\t': 0, '|': 0 };
  for (const ch of head) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && ch in counts) counts[ch] += 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] : ',';
}

export function parseCsv(text, { delimiter = null, limits = LIMITS } = {}) {
  if (typeof text !== 'string') throw new Error('Choose a CSV file.');
  if (text.length > limits.maxBytes) throw new Error(`This file is larger than the ${limits.maxBytes / 1024 / 1024} MB import limit.`);
  if (text.includes('\u0000')) throw new Error('This file contains binary data, not text.');
  const sep = delimiter || detectDelimiter(text);
  const rows = [];
  let row = []; let cell = ''; let inQuotes = false; let started = false; let i = 0;
  const pushCell = () => {
    if (cell.length > limits.maxCell) throw new Error(`A cell in row ${rows.length + 1} is longer than ${limits.maxCell} characters.`);
    row.push(cell); cell = ''; started = false;
    if (row.length > limits.maxCols) throw new Error(`The file has more than ${limits.maxCols} columns.`);
  };
  const pushRow = () => {
    pushCell();
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
    if (rows.length > limits.maxRows + 1) throw new Error(`The file has more than ${limits.maxRows} rows.`);
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i += 2; continue; } inQuotes = false; i += 1; continue; }
      cell += ch; i += 1; continue;
    }
    if (ch === '"' && !started && cell === '') { inQuotes = true; started = true; i += 1; continue; }
    if (ch === sep) { pushCell(); i += 1; continue; }
    if (ch === '\r') { pushRow(); i += text[i + 1] === '\n' ? 2 : 1; continue; }
    if (ch === '\n') { pushRow(); i += 1; continue; }
    cell += ch; started = true; i += 1;
  }
  if (inQuotes) throw new Error('A quoted cell is never closed, so the file is not valid CSV. Nothing was read.');
  if (cell !== '' || row.length) pushRow();
  if (!rows.length) throw new Error('The file is empty.');
  const [headers, ...body] = rows;
  const width = headers.length;
  const ragged = body.filter(item => item.length !== width).length;
  return { delimiter: sep, headers: headers.map(value => value.trim()), rows: body, ragged };
}
