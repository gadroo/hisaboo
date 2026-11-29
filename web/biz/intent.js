// Hindi / Hinglish / English business statements → a PROPOSAL (intent + field patch + warnings). Pure: no storage, no
// confirm. Conservative on purpose: estimates, ranges, foreign currency, several parties and unknown names produce a
// warning and no patch rather than a guessed financial fact. Parties and items are matched by exact saved name only.
import { normalizeNumbers } from '../parser.js';

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bounded = name => new RegExp(`(?<![\\p{L}\\p{N}])${escape(name)}(?![\\p{L}\\p{N}])`, 'iu');
const N = '(\\d+(?:\\.\\d{1,3})?)';
const CUR = '(?:\\s*(?:rupees?|rupaye|rupaiye|rs\\.?|₹|रुपये|रुपए|रुपया))?';
export const UNITS = { kg: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', किलो: 'kg', g: 'g', gm: 'g', gram: 'g', grams: 'g', ग्राम: 'g', l: 'l', ltr: 'l', litre: 'l', liter: 'l', litres: 'l', लीटर: 'l', pcs: 'pcs', pc: 'pcs', piece: 'pcs', pieces: 'pcs', नग: 'pcs', dozen: 'dozen', darjan: 'dozen', दर्जन: 'dozen', packet: 'packet', packets: 'packet', पैकेट: 'packet', box: 'box', boxes: 'box', meter: 'm', metre: 'm', m: 'm' };
const UNIT_RE = Object.keys(UNITS).sort((a, b) => b.length - a.length).map(escape).join('|');

const CONFIRM = /^(?:yes|yes save it|save it|confirm|haan|han|haan ji|haan save karo|haan sahi hai|yes please|haan kar do|save kar do|हाँ|हां|हाँ जी|हां जी|हाँ सही है|सेव करो|हाँ सेव करो|sahi hai|theek hai|ठीक है)$/;
const CANCEL = /^(?:no|nahi|nahin|cancel|cancel karo|cancel it|dont save|don't save|mat karo|rehne do|रहने दो|रद्द करो|नहीं|मत सेव करो|कैंसल)$/;
const DISCARD = /^(?:discard|discard it|discard draft|clear|clear draft|start over|draft hata do|hata do|sab hata do|dobara shuru karo|phir se shuru karo|सब हटाओ|हटा दो|ड्राफ्ट हटाओ|दोबारा शुरू करो|फिर से शुरू करो)$/;
const UNSAFE_AMOUNT = /(?:lagbhag|shayad|around|maybe|approximately|approx\b|about\b|roughly|kareeb|pata nahi|yaad nahi|not sure|don'?t (?:know|remember)|लगभग|शायद|करीब|पता नहीं|याद नहीं)|\d+(?:\.\d+)?\s*(?:-|\b(?:to|or|aur|ya)\b|से|या)\s*\d/iu;
const FOREIGN = /(?:\$|€|£|dollars?|euros?|pounds?|usd|eur)|(?:-\s*\d|\bminus\b|\bnegative\b|माइनस)/iu;

const VERBS = {
  sale: /\b(?:sold|sell|becha|bechi|bech diya|bika|sale)\b|बेचा|बेची|बेच दिया|बिक्री/iu,
  purchase: /\b(?:bought|buy|purchased|purchase|kharida|kharidi|khareeda|kharid(?:a|i)|liya maal)\b|खरीदा|खरीदी|खरीद/iu,
  receipt: /\b(?:received|got|collected|mile|mila|mili|le liye|wasool|aaye)\b|मिले|मिला|वसूल|मिल गए/iu,
  payment: /\b(?:paid|pay|diye|diya|de diye|bhej(?:a|e)|chukaye|chukaya)\b|दिए|दिया|चुकाए|चुकाया|भुगतान/iu,
};
const ASK = /(?:kitna|kitne|balance|baaki|baki|owe|owes|due|how much|कितना|कितने|बाकी|हिसाब)/iu;

// exact-name search. Returns { matches: [doc], ambiguous }: two saved docs with the same words (or two names in one sentence) is ambiguous.
export function findNamed(raw, docs, nameOf) {
  const hits = docs.filter(doc => bounded(nameOf(doc)).test(raw));
  // a longer saved name that contains a shorter hit wins ("Ram Lal" over "Ram")
  const longest = hits.filter(doc => !hits.some(other => other !== doc && nameOf(other).length > nameOf(doc).length && bounded(nameOf(doc)).test(nameOf(other))));
  const names = new Set(longest.map(doc => nameOf(doc).normalize('NFC').toLocaleLowerCase('en-IN')));
  return { docs: longest, ambiguous: longest.length > 1, distinctNames: names.size };
}

export function interpretBusiness(input, { parties = [], items = [] } = {}) {
  const raw = String(input ?? '').trim();
  const out = { intent: 'unknown', patch: {}, line: {}, partyId: '', partyName: '', balanceRole: '', warnings: [] };
  if (!raw) { out.warnings.push('Say or type a sale, purchase, receipt, payment or a balance question.'); return out; }
  if (raw.length > 1000) { out.warnings.push('Use a shorter sentence: one transaction at a time.'); return out; }
  const phrase = raw.toLowerCase().replace(/[.,!?।]/g, '').replace(/\s+/g, ' ').trim();
  if (CONFIRM.test(phrase)) return { ...out, intent: 'confirm' };
  if (CANCEL.test(phrase)) return { ...out, intent: 'cancel' };
  if (DISCARD.test(phrase)) return { ...out, intent: 'discard' };
  const text = normalizeNumbers(raw);
  const simple = text.replace(/[.,!?।]/g, '').replace(/\s+/g, ' ').trim();

  const partyHit = findNamed(raw, parties, doc => doc.latest.data.name);
  if (partyHit.ambiguous) out.warnings.push('I heard more than one saved party name. Record them one at a time, or pick the party yourself.');
  else if (partyHit.docs.length === 1) { out.partyId = partyHit.docs[0].docId; out.partyName = partyHit.docs[0].latest.data.name; }
  const sameNameCount = partyHit.docs.length === 1 ? parties.filter(doc => doc.latest.data.name.normalize('NFC').toLocaleLowerCase('en-IN') === out.partyName.normalize('NFC').toLocaleLowerCase('en-IN')).length : 0;
  if (sameNameCount > 1) { out.partyId = ''; out.warnings.push(`There are ${sameNameCount} parties named “${out.partyName}”. Pick the right one from the list.`); }

  if (ASK.test(text) && !/\d/.test(text.replace(partyHit.docs[0]?.latest.data.name || '§', ''))) {
    const asksPayable = /(?:\bi owe\b|\bowe (?:to )?him\b|supplier|dena|dene|देना|मुझे देना|मैं कितना)/iu.test(text);
    return { ...out, intent: 'balance', balanceRole: asksPayable ? 'supplier' : /(?:customer|owes me|owe me|lena|lene|लेना|मुझे)/iu.test(text) ? 'customer' : '' };
  }
  if (FOREIGN.test(text)) { out.warnings.push('Only non-negative amounts in Indian rupees are supported. Please check the fields.'); return out; }
  if (UNSAFE_AMOUNT.test(text)) { out.warnings.push('I heard an estimate, range or uncertain amount. Say one exact amount.'); return out; }

  // "nothing received / kuch nahi diya" alone answers the amount-settled-now question; it is not a payment.
  if (!/\d/.test(text) && /(?:nothing received|nothing paid|kuch nahi (?:mila|diya)|कुछ नहीं (?:मिला|दिया)|abhi kuch nahi|no payment|udhaar|udhar|उधार|on credit)/iu.test(text)) return { ...out, intent: 'answer', patch: { paidNow: '0' } };
  // ---- which kind of statement. Exactly one kind or nothing.
  const kinds = Object.entries(VERBS).filter(([, expression]) => expression.test(raw) || expression.test(text)).map(([kind]) => kind);
  const hasGoods = new RegExp(`${N}\\s*(?:${UNIT_RE})(?![\\p{L}])`, 'iu').test(text);
  let kind = null;
  if (kinds.length === 1) kind = kinds[0];
  else if (kinds.length === 2 && kinds.includes('sale') && kinds.includes('receipt') && hasGoods) kind = 'sale'; // "sold … 200 mile": goods plus an amount received now
  else if (kinds.length === 2 && kinds.includes('purchase') && kinds.includes('payment') && hasGoods) kind = 'purchase';
  else if (kinds.length > 1) { out.warnings.push('I heard more than one kind of transaction. Say a sale, a purchase, a receipt or a payment on its own.'); return out; }
  // goods + "ko/to" + a known party without a verb is not guessed
  if (!kind) {
    if (/^\d+(?:\.\d{1,3})?$/.test(simple)) { out.line.bare = simple; out.intent = 'answer'; return out; }
    out.intent = 'answer';
    const rate = text.match(new RegExp(`(?:rate|price|दाम|भाव)\\s*(?:is|hai|है|:)?\\s*${N}`, 'iu'));
    const paid = text.match(new RegExp(`(?:paid now|received now|abhi mile|abhi diye|nothing received|kuch nahi mila|कुछ नहीं मिला)`, 'iu'));
    if (rate) out.line.rate = rate[1];
    if (/(?:nothing received|nothing paid|kuch nahi (?:mila|diya)|कुछ नहीं (?:मिला|दिया)|abhi kuch nahi|no payment)/iu.test(text)) out.patch.paidNow = '0';
    const qty = text.match(new RegExp(`${N}\\s*(${UNIT_RE})(?![\\p{L}])`, 'iu'));
    if (qty) { out.line.qty = qty[1]; out.line.unit = UNITS[qty[2].toLowerCase()]; }
    const itemHit = findNamed(raw, items, doc => doc.latest.data.name);
    if (itemHit.docs.length === 1) out.line.itemId = itemHit.docs[0].docId;
    if (!rate && !paid && !qty && !itemHit.docs.length && !out.partyId && !out.patch.paidNow) { out.intent = 'unknown'; out.warnings.push('I could not safely understand that. Use the form fields, or say a sale, purchase, receipt or payment.'); }
    return out;
  }
  if (partyHit.ambiguous) return { ...out, intent: 'unknown', partyId: '', partyName: '' };
  out.intent = kind;

  // ---- money-only statements: receipt / payment
  const received = text.match(new RegExp(`(?:received|got|collected|paid(?:\\s+me)?|मिले|मिला)\\s*(?:me\\s*)?(?:₹\\s*)?${N}`, 'iu')) || text.match(new RegExp(`${N}${CUR}\\s*(?:mile\\b|mila\\b|mili\\b|wasool|मिले|मिला|मिली|मिल गए)`, 'iu'));
  const paidOut = text.match(new RegExp(`(?:paid|pay|gave)\\s*(?:₹\\s*)?${N}`, 'iu')) || text.match(new RegExp(`${N}${CUR}\\s*(?:diye\\b|diya\\b|chukaye\\b|दिए|दिया|चुकाए)`, 'iu'));
  const amounts = [...text.matchAll(new RegExp(`(?<![\\w.])${N}(?![\\w.]*\\s*(?:${UNIT_RE})(?![\\p{L}]))`, 'giu'))].map(match => match[1]);
  if (kind === 'receipt' || kind === 'payment') {
    const hit = kind === 'receipt' ? received : paidOut;
    if (hit) out.patch.amount = hit[1];
    else if (new Set(amounts).size === 1) out.patch.amount = amounts[0];
    else if (amounts.length) out.warnings.push('I heard several numbers. Say the amount once, clearly.');
    return out;
  }

  // ---- sale / purchase: goods, rate, and what was settled now
  const qtys = [...text.matchAll(new RegExp(`${N}\\s*(${UNIT_RE})(?![\\p{L}])`, 'giu'))];
  const ratePatterns = [
    new RegExp(`(?:at|@|rate|price)\\s*(?:of\\s*)?(?:₹\\s*)?${N}${CUR}\\s*(?:per|a|/|each)?`, 'iu'),
    new RegExp(`${N}${CUR}\\s*(?:per|/)\\s*(?:${UNIT_RE}|piece|pc|unit|dozen)`, 'iu'),
    new RegExp(`${N}${CUR}\\s*ke\\s*(?:hisab|hisaab)\\s*se`, 'iu'),
    new RegExp(`${N}\\s*(?:rupees?|rupaye|rupaiye|rs\\.?|₹|रुपये|रुपए|रुपया)\\s*(?:(?:prati|per)\\s*)?(?:${UNIT_RE}|piece|pc|unit)(?![\\p{L}])`, 'iu'),
    new RegExp(`(?:${UNIT_RE})\\s*(?:ke|ka|ki)\\s*${N}`, 'iu'),
  ];
  const rates = new Set(ratePatterns.map(expression => text.match(expression)?.[1]).filter(Boolean));
  if (qtys.length > 1 && new Set(qtys.map(m => `${m[1]}${UNITS[m[2].toLowerCase()]}`)).size > 1) { out.warnings.push('I heard more than one item or quantity. Record one item at a time (you can add more lines afterwards).'); return { ...out, intent: 'unknown' }; }
  if (qtys[0]) { out.line.qty = qtys[0][1]; out.line.unit = UNITS[qtys[0][2].toLowerCase()]; }
  if (rates.size > 1) { out.warnings.push('I heard two different prices. Say one price.'); return { ...out, intent: 'unknown', line: {} }; }
  if (rates.size === 1) out.line.rate = [...rates][0];
  const settle = kind === 'sale' ? received : paidOut;
  if (settle && !rates.has(settle[1])) out.patch.paidNow = settle[1];
  else if (/(?:nothing received|nothing paid|kuch nahi (?:mila|diya)|कुछ नहीं (?:मिला|दिया)|udhaar|udhar|उधार|on credit)/iu.test(text)) out.patch.paidNow = '0';
  const itemHit = findNamed(raw, items, doc => doc.latest.data.name);
  if (itemHit.ambiguous) out.warnings.push('I heard more than one catalog item. Record one item at a time.');
  else if (itemHit.docs.length === 1) out.line.itemId = itemHit.docs[0].docId;
  if (!out.line.qty && !out.line.rate && !out.line.itemId && !out.patch.paidNow && !out.partyId) { out.warnings.push('I could not safely understand the quantity, price or party. Use the form fields.'); return { ...out, intent: 'unknown' }; }
  return out;
}
