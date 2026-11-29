// Pure text → bill candidates. Input is raw OCR/PDF text; output is a PROPOSAL with provenance, never a
// saved record. Anything ambiguous (two plausible dates, two different totals, a line whose qty × rate
// does not equal its amount, a total that does not match the lines) is surfaced, not resolved silently.
import { mulDivHalfUp, parseQty3, parseRupees, nameKey } from '../money.js';

const AMOUNT = String.raw`(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d{1,2})?)`;
const NUM = String.raw`(\d[\d,]*(?:\.\d+)?)`;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

export function normalizeBillText(text) {
  return String(text ?? '').normalize('NFKC').replace(/[०-९]/g, c => String(c.charCodeAt(0) - 2406)).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/[|¦]/g, ' ');
}
const money = raw => { try { return parseRupees(String(raw).replace(/,/g, '')); } catch { return null; } };
const iso = (y, m, d) => {
  const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const check = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(check.getTime()) && check.toISOString().slice(0, 10) === date ? date : null;
};

function findDates(lines) {
  const found = [];
  lines.forEach((line, index) => {
    for (const m of line.matchAll(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/g)) { const value = iso(m[1], m[2], m[3]); if (value) found.push({ line: index, raw: m[0], options: [value] }); }
    for (const m of line.matchAll(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/g)) {
      const [a, b, year] = [Number(m[1]), Number(m[2]), m[3]];
      const dmy = iso(year, b, a); const mdy = iso(year, a, b);
      const options = [...new Set([dmy, mdy].filter(Boolean))];
      if (options.length) found.push({ line: index, raw: m[0], options });
    }
    for (const m of line.matchAll(/\b(\d{1,2})[ -]([A-Za-z]{3,9})[ ,.-]+(\d{4})\b/g)) {
      const month = MONTHS[m[2].toLowerCase().slice(0, 3)];
      const value = month ? iso(m[3], month, m[1]) : null;
      if (value) found.push({ line: index, raw: m[0], options: [value] });
    }
  });
  return found;
}

export function extractBill(rawText, { confidences = [] } = {}) {
  const text = normalizeBillText(rawText);
  const lines = text.split('\n').map(line => line.trim());
  const warnings = [];
  const result = { fields: {}, lines: [], warnings, candidates: { dates: [], totals: [] }, computedTotalPaise: null, mismatchPaise: null, taxPrintedPaise: null, charCount: text.trim().length };
  if (text.trim().length < 12) { warnings.push('Almost no text was found. Try a sharper or better-lit image, or enter the bill by hand.'); return result; }

  // ---- bill number
  for (const [index, line] of lines.entries()) {
    const m = line.match(/(?:invoice|bill|inv|voucher)\s*(?:no|number|num|#)\.?\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9/_-]{0,38})/i);
    if (m && !/^(?:date|no)$/i.test(m[1])) { result.fields.billNo = { value: m[1], line: index, raw: line }; break; }
  }

  // ---- date (never guess between day-first and month-first)
  const dates = findDates(lines);
  result.candidates.dates = dates;
  const preferred = dates.find(item => /date|dated|दिनांक|तारीख/i.test(lines[item.line])) || dates[0];
  if (preferred) {
    if (preferred.options.length === 1) result.fields.date = { value: preferred.options[0], raw: preferred.raw, line: preferred.line, ambiguous: false };
    else {
      result.fields.date = { value: '', raw: preferred.raw, line: preferred.line, ambiguous: true, options: preferred.options };
      warnings.push(`The date “${preferred.raw}” could be ${preferred.options.join(' or ')}. Choose the correct one; nothing was assumed.`);
    }
    if (new Set(dates.map(item => item.options.join('|'))).size > 1) warnings.push('More than one date appears on the bill. Check that the chosen date is the bill date.');
  } else warnings.push('No date was recognised. Choose the bill date yourself.');

  // ---- item lines: description, qty, rate, amount on one line
  const itemPattern = new RegExp(String.raw`^(?:\d{1,3}[.)]\s+)?(.*?[\p{L}\p{M}][^\d]*?)\s+${NUM}\s*(?:x|×|@)?\s+${AMOUNT}\s+${AMOUNT}$`, 'iu');
  let firstItem = -1;
  lines.forEach((line, index) => {
    if (!line || /\b(total|subtotal|sub total|tax|gst|cgst|sgst|igst|discount|round)/i.test(line)) return;
    const m = line.match(itemPattern);
    if (!m) return;
    const description = m[1].replace(/[\s:.-]+$/, '').trim();
    if (description.length < 2) return;
    if (firstItem < 0) firstItem = index;
    const amountPaise = money(m[4]);
    const ratePaise = money(m[3]);
    let qty = null;
    try { qty = parseQty3(m[2].replace(/,/g, '')); } catch { /* flagged below */ }
    const item = { description, qty: m[2].replace(/,/g, ''), rate: m[3].replace(/,/g, ''), amount: m[4].replace(/,/g, ''), raw: line, line: index, flags: [], confidence: confidences[index] ?? null };
    if (qty == null || ratePaise == null || amountPaise == null) item.flags.push('unreadable');
    else {
      let expected = null;
      try { expected = mulDivHalfUp(qty, ratePaise, 1000); } catch { /* out of range */ }
      if (expected !== amountPaise) { item.flags.push('qty×rate≠amount'); item.expectedAmount = expected == null ? null : `${Math.floor(expected / 100)}.${String(expected % 100).padStart(2, '0')}`; }
    }
    if (item.confidence != null && item.confidence < 60) item.flags.push('low-confidence');
    result.lines.push(item);
  });
  if (!result.lines.length) warnings.push('No item lines were recognised. The raw text is shown so you can copy values, or enter the bill by hand.');
  result.lines.filter(item => item.flags.includes('qty×rate≠amount')).forEach(item => warnings.push(`Line “${item.description}”: ${item.qty} × ${item.rate} does not equal ${item.amount}. Check the quantity, rate and amount against the bill.`));
  result.lines.filter(item => item.flags.includes('unreadable')).forEach(item => warnings.push(`Line “${item.description}” has a number that could not be read cleanly.`));

  // ---- totals and tax lines
  const totals = []; let tax = 0; let sawTax = false; let subtotal = null;
  lines.forEach((line, index) => {
    if (/sub\s*-?\s*total/i.test(line)) { const m = line.match(new RegExp(AMOUNT + String.raw`\s*$`, 'i')); if (m) subtotal = money(m[1]); return; }
    if (/\b(?:cgst|sgst|igst|gst|tax|vat)\b/i.test(line) && !/total/i.test(line)) { const m = line.match(new RegExp(AMOUNT + String.raw`\s*$`, 'i')); const value = m ? money(m[1]) : null; if (value != null && !/%\s*$/.test(line)) { tax += value; sawTax = true; } return; }
    const m = line.match(new RegExp(String.raw`(grand\s*total|total\s*amount|net\s*payable|amount\s*payable|amount\s*due|net\s*amount|total)\b[^\d]{0,12}` + AMOUNT.replace('(?:₹|rs\\.?|inr)?\\s*', '(?:₹|rs\\.?|inr)?\\s*') + String.raw`\s*$`, 'i'));
    if (m) { const value = money(m[2]); if (value != null) totals.push({ label: m[1].toLowerCase().replace(/\s+/g, ' '), paise: value, line: index, raw: line }); }
  });
  result.candidates.totals = totals;
  if (totals.length) {
    const grand = [...totals].reverse().find(item => /grand|payable|due|net/.test(item.label)) || totals[totals.length - 1];
    result.fields.totalPrinted = { paise: grand.paise, raw: grand.raw, line: grand.line };
    if (new Set(totals.map(item => item.paise)).size > 1) warnings.push(`The bill shows several totals (${[...new Set(totals.map(item => item.paise / 100))].join(', ')}). “${grand.raw}” was taken as the printed total; check it.`);
  } else warnings.push('No printed total was recognised, so the lines cannot be cross-checked.');
  if (sawTax) result.taxPrintedPaise = tax;

  // ---- cross-check
  const lineTotals = result.lines.map(item => money(item.amount));
  if (result.lines.length && lineTotals.every(value => value != null)) {
    result.computedTotalPaise = lineTotals.reduce((a, b) => a + b, 0);
    if (result.fields.totalPrinted) {
      const printed = result.fields.totalPrinted.paise;
      const withTax = result.computedTotalPaise + (result.taxPrintedPaise || 0);
      result.mismatchPaise = printed - withTax;
      if (result.mismatchPaise !== 0 && printed !== result.computedTotalPaise) warnings.push(`The printed total (${printed / 100}) does not match the item lines${sawTax ? ' plus printed tax' : ''} (${withTax / 100}); the difference is ${result.mismatchPaise / 100}. A line may have been misread or missed.`);
      else if (printed === result.computedTotalPaise && sawTax) result.mismatchPaise = 0;
      if (subtotal != null && subtotal !== result.computedTotalPaise) warnings.push(`The printed subtotal (${subtotal / 100}) differs from the sum of the lines (${result.computedTotalPaise / 100}).`);
    }
  }

  // ---- supplier name: a suggestion from the first text-only line, never auto-selected
  const head = lines.slice(0, Math.max(1, firstItem < 0 ? 6 : firstItem)).find(line => /[\p{L}]{3,}/u.test(line) && !/(invoice|bill|tax|gstin|date|phone|tel|mobile|address|^\d)/i.test(line));
  if (head) result.fields.supplierName = { value: head.slice(0, 120), line: lines.indexOf(head), suggestion: true };
  return result;
}

// Convert a candidate into a purchase draft the person still has to review. Matches are suggestions by exact name only.
export function candidateToPurchaseDraft(candidate, view, newDraft, { partyId = '' } = {}) {
  const lines = candidate.lines.map(item => {
    const match = view.itemsNamed(item.description)[0];
    return { itemId: match ? match.docId : '', name: item.description, unit: match ? match.latest.data.unit : 'pcs', qty: item.qty, rate: item.rate, discount: '', tax: '', hsn: '' };
  });
  if (candidate.taxPrintedPaise) {
    const tax = candidate.taxPrintedPaise;
    lines.push({ itemId: '', name: 'Tax as printed on the bill', unit: 'lot', qty: '1', rate: `${Math.floor(tax / 100)}.${String(tax % 100).padStart(2, '0')}`, discount: '', tax: '', hsn: '' });
  }
  const supplier = candidate.fields.supplierName ? view.partiesNamed(candidate.fields.supplierName.value).filter(doc => doc.latest.data.roles.includes('supplier')) : [];
  return newDraft('purchase', {
    partyId: partyId || (supplier.length === 1 ? supplier[0].docId : ''),
    reference: candidate.fields.billNo?.value || '',
    date: candidate.fields.date && !candidate.fields.date.ambiguous ? candidate.fields.date.value : '',
    lines,
    amount: !lines.length && candidate.fields.totalPrinted ? `${Math.floor(candidate.fields.totalPrinted.paise / 100)}.${String(candidate.fields.totalPrinted.paise % 100).padStart(2, '0')}` : '',
    paidNow: '', source: 'ocr', origin: 'bill scan',
  });
}
export const _internal = { nameKey };
