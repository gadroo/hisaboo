// Money, quantity and number-word primitives shared by the wage notebook and the business
// book. Paise are integers; quantities are fixed-point integers; every product or division
// goes through BigInt and is range-checked, so no float ever decides a rupee.
export const MAX_PAISE = 1_000_000_000_000;
export function todayISO() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function parseRupees(value) {
  const text = String(value ?? '').trim().replace(/[०-९]/g, c => String(c.charCodeAt(0) - 2406));
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('Enter rupees using digits, with at most two decimal places.');
  const [whole, fraction = ''] = text.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_PAISE) throw new Error('Amount is outside the supported range.');
  return amount;
}

export const decimalRupees = paise => `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}`;
export function formatMoney(paise) {
  if (!Number.isSafeInteger(paise)) throw new Error('Invalid money value.');
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: paise % 100 ? 2 : 0 }).format(paise / 100);
}

const HI = ['शून्य','एक','दो','तीन','चार','पाँच','छह','सात','आठ','नौ','दस','ग्यारह','बारह','तेरह','चौदह','पंद्रह','सोलह','सत्रह','अठारह','उन्नीस','बीस','इक्कीस','बाईस','तेईस','चौबीस','पच्चीस','छब्बीस','सत्ताईस','अट्ठाईस','उनतीस','तीस','इकतीस','बत्तीस','तैंतीस','चौंतीस','पैंतीस','छत्तीस','सैंतीस','अड़तीस','उनतालीस','चालीस','इकतालीस','बयालीस','तैंतालीस','चवालीस','पैंतालीस','छियालीस','सैंतालीस','अड़तालीस','उनचास','पचास','इक्यावन','बावन','तिरपन','चौवन','पचपन','छप्पन','सत्तावन','अट्ठावन','उनसठ','साठ','इकसठ','बासठ','तिरसठ','चौंसठ','पैंसठ','छियासठ','सड़सठ','अड़सठ','उनहत्तर','सत्तर','इकहत्तर','बहत्तर','तिहत्तर','चौहत्तर','पचहत्तर','छिहत्तर','सतहत्तर','अठहत्तर','उनासी','अस्सी','इक्यासी','बयासी','तिरासी','चौरासी','पचासी','छियासी','सत्तासी','अट्ठासी','नवासी','नब्बे','इक्यानवे','बानवे','तिरानवे','चौरानवे','पंचानवे','छियानवे','सत्तानवे','अट्ठानवे','निन्यानवे'];
const EN = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
const TENS = ['', '', 'twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
export function numberWords(number, language = 'hi-IN') {
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('A spoken number must be a non-negative integer.');
  const hindi = language.startsWith('hi');
  if (number < (hindi ? 100 : 20)) return hindi ? HI[number] : EN[number];
  if (!hindi && number < 100) return `${TENS[Math.floor(number / 10)]}${number % 10 ? ` ${EN[number % 10]}` : ''}`;
  for (const [scale, hi, en] of [[10_000_000, 'करोड़', 'crore'], [100_000, 'लाख', 'lakh'], [1000, 'हजार', 'thousand'], [100, 'सौ', 'hundred']]) {
    if (number >= scale) return `${numberWords(Math.floor(number / scale), language)} ${hindi ? hi : en}${number % scale ? ` ${numberWords(number % scale, language)}` : ''}`;
  }
  throw new Error('Unsupported spoken number.');
}
export function spokenMoney(paise, language = 'hi-IN') {
  if (!Number.isSafeInteger(paise) || Math.abs(paise) > MAX_PAISE) throw new Error('Invalid money value.');
  const amount = Math.abs(paise);
  const hindi = language.startsWith('hi');
  const sign = paise < 0 ? (hindi ? 'माइनस ' : 'minus ') : '';
  return `${sign}${numberWords(Math.floor(amount / 100), language)} ${hindi ? 'रुपये' : 'rupees'}${amount % 100 ? ` ${numberWords(amount % 100, language)} ${hindi ? 'पैसे' : 'paise'}` : ''}`;
}

// ---------------------------------------------------------------- fixed-point and checked arithmetic
export const MAX_QTY3 = 1_000_000_000; // 1,000,000.000 units, in milli-units
const digits = value => String(value ?? '').trim().replace(/[०-९]/g, c => String(c.charCodeAt(0) - 2406)).replace(/,(?=\d{3}(?!\d))/g, '');

// Parses decimal text into an integer scaled by 10^places. No exponents, signs or float math.
function parseFixed(value, places, label) {
  const text = digits(value);
  if (!new RegExp(`^\\d+(?:\\.\\d{1,${places}})?$`).test(text)) throw new Error(label);
  const [whole, fraction = ''] = text.split('.');
  const scaled = BigInt(whole) * 10n ** BigInt(places) + BigInt(fraction.padEnd(places, '0'));
  if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(label);
  return Number(scaled);
}
export function parseQty3(value) {
  const qty3 = parseFixed(value, 3, 'Enter a quantity with at most three decimal places.');
  if (qty3 <= 0 || qty3 > MAX_QTY3) throw new Error('Quantity must be above zero and at most 1,000,000.');
  return qty3;
}
// Signed variant for stock adjustments (+ adds stock, - removes it). Zero is rejected.
export function parseSignedQty3(value) {
  const text = digits(value);
  const negative = text.startsWith('-');
  const magnitude = parseFixed(negative ? text.slice(1) : text, 3, 'Enter a quantity with at most three decimal places.');
  if (magnitude <= 0 || magnitude > MAX_QTY3) throw new Error('Adjustment must be above zero and at most 1,000,000.');
  return negative ? -magnitude : magnitude;
}
// Percent with up to two decimals → basis points (12.5 → 1250). 0–100 only.
export function parsePercentBp(value) {
  const bp = parseFixed(value, 2, 'Enter a percentage with at most two decimal places.');
  if (bp > 10000) throw new Error('A percentage cannot exceed 100.');
  return bp;
}
export function formatQty3(qty3) {
  if (!Number.isSafeInteger(qty3)) throw new Error('Invalid quantity.');
  const sign = qty3 < 0 ? '-' : '';
  const abs = Math.abs(qty3);
  const whole = Math.floor(abs / 1000);
  const fraction = String(abs % 1000).padStart(3, '0').replace(/0+$/, '');
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}
export const formatBp = bp => { const whole = Math.floor(bp / 100); const frac = String(bp % 100).padStart(2, '0').replace(/0+$/, ''); return `${whole}${frac ? `.${frac}` : ''}%`; };

// round_half_up(a * b / d) for non-negative integers, computed exactly with BigInt and checked
// against the paise range. Documented rule: ties round up (0.5 → 1), e.g. 1.5 units × ₹1 = ₹2 .
export function mulDivHalfUp(a, b, d, limit = MAX_PAISE) {
  if (![a, b, d].every(Number.isSafeInteger) || a < 0 || b < 0 || d <= 0) throw new Error('Invalid arithmetic input.');
  const product = BigInt(a) * BigInt(b);
  const divisor = BigInt(d);
  const result = (product * 2n + divisor) / (divisor * 2n);
  if (result > BigInt(limit)) throw new Error('This amount is outside the supported range.');
  return Number(result);
}
export function addChecked(...values) {
  let total = 0;
  for (const value of values) {
    total += value;
    if (!Number.isSafeInteger(total) || Math.abs(total) > MAX_PAISE * 100) throw new Error('Totals exceed the supported range.');
  }
  return total;
}

// ---------------------------------------------------------------- exports
// Spreadsheets run text beginning with = + - @ (or tab/CR) as a formula. Prefix such cells and quote all.
export function csvCell(value) {
  let text = String(value ?? '').replace(/\r\n?|\n/g, ' ');
  // a plain negative decimal (e.g. -40.00 from integer paise) cannot be a formula, so it stays machine-readable
  if (/^[\s]*[=+\-@\t\r]/.test(text) && !/^-\d{1,15}(\.\d{1,3})?$/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}
export const csvRows = rows => '﻿' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';

export function validISODate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text;
}
// Signed paise as plain decimal text for machine-readable exports: -1234 -> "-12.34".
export const decimalSigned = paise => `${paise < 0 ? '-' : ''}${decimalRupees(Math.abs(paise))}`;
export const nameKey = value => String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-IN');
