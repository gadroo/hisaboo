import { numberWords } from './core.js';

const words = new Map();
for (let index = 0; index < 100; index += 1) words.set(numberWords(index, 'hi-IN'), index);
for (let index = 0; index < 100; index += 1) words.set(numberWords(index, 'en-IN'), index);
const aliases = {
  ek: 1, do: 2, teen: 3, tin: 3, chaar: 4, char: 4, paanch: 5, panch: 5,
  chhe: 6, chhah: 6, cheh: 6, saat: 7, aath: 8, nau: 9, das: 10,
  gyarah: 11, gyaarah: 11, barah: 12, baarah: 12, terah: 13,
  chaudah: 14, pandrah: 15, solah: 16, satrah: 17, atharah: 18,
  unnis: 19, bees: 20, tees: 30, chalis: 40, chaalis: 40, pachaas: 50,
  pachas: 50, saath: 60, sattar: 70, assi: 80, nabbe: 90,
  aadha: 0.5, aadhe: 0.5, half: 0.5, dedh: 1.5, dhai: 2.5,
  'आधा': 0.5, 'आधे': 0.5, 'डेढ़': 1.5, 'डेढ': 1.5, 'ढाई': 2.5,
  'पांच': 5, 'छः': 6, 'पन्द्रह': 15, 'शुन्य': 0, 'हज़ार': 1000,
};
for (const [word, value] of Object.entries(aliases)) words.set(word, value);
const scales = new Map([
  ['hundred', 100], ['sau', 100], ['सौ', 100],
  ['thousand', 1000], ['hazaar', 1000], ['hazar', 1000], ['हजार', 1000], ['हज़ार', 1000],
  ['lakh', 100000], ['lakhs', 100000], ['लाख', 100000],
  ['crore', 10000000], ['करोड़', 10000000],
]);
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const simpleTokens = [...words.keys(), ...scales.keys()].filter(word => !word.includes(' ')).sort((a, b) => b.length - a.length).map(escape).join('|');
const numericToken = `(?:\\d+(?:\\.\\d+)?|${simpleTokens})`;
const numericRun = new RegExp(`(?<![\\p{L}\\p{N}])${numericToken}(?:[ -]+(?:and[ -]+)?${numericToken})*(?![\\p{L}\\p{N}])`, 'giu');

export function parseNumberPhrase(phrase) {
  const clean = phrase.toLowerCase().trim();
  if (/^\d+(?:\.\d+)?$/.test(clean)) return Number(clean);
  const tokens = clean.split(/[\s-]+/).filter(token => token !== 'and');
  let total = 0;
  let current = 0;
  let previousUnit = null;
  let hasValue = false;
  for (const token of tokens) {
    if (scales.has(token)) {
      const scale = scales.get(token);
      if (scale === 100) current = (current || 1) * scale;
      else { total += (current || 1) * scale; current = 0; }
      previousUnit = null;
      hasValue = true;
      continue;
    }
    const unit = /^\d+(?:\.\d+)?$/.test(token) ? Number(token) : words.get(token);
    if (unit == null) return null;
    if (previousUnit !== null && !(previousUnit >= 20 && previousUnit < 100 && previousUnit % 10 === 0 && unit > 0 && unit < 10)) return null;
    current += unit;
    previousUnit = unit;
    hasValue = true;
  }
  const result = total + current;
  return hasValue && Number.isFinite(result) && result >= 0 ? result : null;
}

export function normalizeNumbers(input) {
  const text = String(input).normalize('NFKC')
    .replace(/[०-९]/g, char => String(char.charCodeAt(0) - 2406))
    .replace(/(\d),(?=\d)/g, '$1').replace(/[।]/g, '.').toLowerCase();
  return text.replace(numericRun, phrase => {
    const value = parseNumberPhrase(phrase);
    return value == null ? phrase : String(value);
  });
}

const cleanName = value => value.trim().replace(/^[\s,.:;]+|[\s,.:;]+$/g, '').replace(/^(?:(?:maine|main|aaj|kal|मैंने|मैं|आज|कल)\s+)+/i, '').trim();
const sameName = (left, right) => left.normalize('NFC').trim().toLocaleLowerCase('en-IN') === right.normalize('NFC').trim().toLocaleLowerCase('en-IN');
function findEmployer(raw, known, query = false) {
  const named = known.filter(name => new RegExp(`(?<![\\p{L}\\p{N}])${escape(name)}(?![\\p{L}\\p{N}])`, 'iu').test(raw));
  if (named.length > 1) return { name: '', ambiguous: true };
  let name = '';
  const patterns = query ? [
    /^(.+?)\s+(?:se|से)\s+/iu,
    /(?:balance\s+(?:for|with)|from|for)\s+(.+?)(?:[?!.]|$)/iu,
    /^(.+?)(?:'s|\s+ka|\s+का)\s+(?:balance|हिसाब|hisab)/iu,
  ] : [
    /^(.+?)\s+(?:ke\s+(?:yahan|yahaan|paas)|के\s*(?:यहाँ|यहां|पास))/iu,
    /(?:worked|work|काम).+?\bfor\s+(.+?)(?=\s+(?:at|on|and|received|got)\b|[.!;]|$)/iu,
    /^(.+?)\s+(?:paid(?:\s+me)?|ne\s+(?:aaj\s+)?|ने\s*(?:आज\s*)?)/iu,
    /(?:employer|naam|नाम)\s*(?:is|hai|है|:)?\s+(.+?)(?:[.!;]|$)/iu,
  ];
  for (const expression of patterns) {
    const match = raw.match(expression);
    if (match) { name = cleanName(match[1]); break; }
  }
  if (name && /\s(?:and|aur|और)\s|[&/]/iu.test(name)) return { name: '', ambiguous: true };
  if (named.length) return { name: named[0], ambiguous: false };
  const canonical = known.find(item => sameName(item, name));
  return { name: canonical || name, ambiguous: false };
}

function matches(text, expressions) {
  const found = [];
  for (const expression of expressions) {
    for (const match of text.matchAll(expression)) found.push({ index: match.index, value: match[1] });
  }
  return found.sort((a, b) => a.index - b.index);
}
const number = '(\\d+(?:\\.\\d{1,2})?)';
const currency = '(?:\\s*(?:rupees?|rs\\.?|रुपये|रुपए))?';

export function interpret(input, { draft = null, employers = [] } = {}) {
  const raw = String(input || '').trim();
  const result = { intent: 'unknown', patch: {}, employer: '', warnings: [] };
  if (!raw) { result.warnings.push('Say or type a work entry, payment, correction or balance question.'); return result; }
  if (raw.length > 2000) { result.warnings.push('Use a shorter account, one employer at a time.'); return result; }
  const text = normalizeNumbers(raw);
  const simple = text.replace(/[.,!?।]/g, '').replace(/\s+/g, ' ').trim();
  // "kar do" must stay a phrase here: number normalization would read "do" as the digit 2.
  const phrase = raw.toLowerCase().replace(/[.,!?।]/g, '').replace(/\s+/g, ' ').trim();
  if (/^(?:yes|yes save it|save it|confirm|haan|han|haan ji|haan save karo|haan sahi hai|yes please|haan kar do|save kar do|हाँ कर दो|सेव कर दो|हाँ|हां|हाँ जी|हां जी|हाँ सही है|सेव करो|हाँ सेव करो|sahi hai|theek hai|ठीक है)$/.test(phrase)) return { ...result, intent: 'confirm' };
  if (/^(?:no|nahi|nahin|cancel|cancel karo|cancel it|dont save|don't save|mat karo|rehne do|रहने दो|रद्द करो|नहीं|मत सेव करो|कैंसल)$/.test(phrase)) return { ...result, intent: 'cancel' };
  if (/^(?:discard|discard it|discard draft|clear|clear draft|start over|draft hata do|hata do|sab hata do|dobara shuru karo|phir se shuru karo|सब हटाओ|हटा दो|ड्राफ्ट हटाओ|दोबारा शुरू करो|फिर से शुरू करो)$/.test(phrase)) return { ...result, intent: 'discard' };

  // Asking to open a saved entry for correction. Only a name already in the notebook is accepted.
  if (/(?:\b(?:edit|correct|fix|change|sudh\w*|badal\w*)\b|सुधार|बदल)/iu.test(text) && /(?:\b(?:entry|record|entries)\b|एंट्री|रिकॉर्ड)/iu.test(text) && !/\d/.test(text)) {
    const known = employers.find(name => new RegExp(`(?<![\\p{L}\\p{N}])${escape(name)}(?![\\p{L}\\p{N}])`, 'iu').test(raw));
    return { ...result, intent: 'target', employer: known || '' };
  }
  const query = /(?:kitna|kitne|balance|baaki|baki|how much|कितना|कितने|बाकी|हिसाब)/iu.test(text);
  const employer = findEmployer(raw, employers, query);
  if (employer.ambiguous) result.warnings.push('I heard more than one employer. Record them separately, or choose the correct label.');
  if (query) return { ...result, intent: 'balance', employer: employer.name };
  const correction = /^(?:nahi|nahin|no\b|not\b|actually|correction|correct\b|नहीं|गलत|सुधार)/iu.test(text)
    || /(?:nahi|nahin|not|नहीं)\s*[,;]?\s*\d/iu.test(text);
  const days = matches(text, [new RegExp(`${number}\\s*(?:days?\\b|din\\b|दिन)`, 'giu')]);
  const rates = matches(text, [
    new RegExp(`${number}${currency}\\s*(?:per\\s+day|a\\s+day|daily|roz\\b|roj\\b|रोज़?|प्रतिदिन|दिन का)(?![\\p{L}\\p{M}])`, 'giu'),
    new RegExp(`(?:daily rate|rate|दिहाड़ी|दर)\\s*(?:is|hai|है|:)?\\s*${number}`, 'giu'),
  ]);
  const receipts = matches(text, [
    new RegExp(`(?:received|got|paid(?:\\s+me)?|payment(?:\\s+of)?|मिले|मिला|दिए|दिया)\\s*(?:me\\s*)?(?:₹\\s*)?${number}`, 'giu'),
    new RegExp(`${number}${currency}\\s*(?:mile\\b|mila\\b|mili\\b|diye\\b|diya\\b|मिले|मिला|मिली|दिए|दिया|मिल गए)`, 'giu'),
  ]);
  const noPayment = /(?:no payment|nothing received|not paid(?: yet)?|(?:kuch(?: bhi)?\s+)?(?:nahi|nahin)\s+(?:mile|mila|mili)|(?:पैसे\s*)?(?:नहीं|नही)\s*(?:मिले|मिला))/iu.test(text);
  if (days.length) result.patch.days = days[days.length - 1].value;
  if (rates.length) result.patch.rate = rates[rates.length - 1].value;
  if (receipts.length) result.patch.received = receipts[receipts.length - 1].value;
  else if (noPayment) result.patch.received = '0';
  if (employer.name && !employer.ambiguous) result.patch.employer = employer.name;
  if (!correction && (days.length || rates.length)) result.patch.kind = 'work';
  else if (!correction && receipts.length && !(draft?.kind === 'work' && (draft.days || draft.rate))) result.patch.kind = 'payment';

  if (/^\d+(?:\.\d{1,2})?$/.test(simple) && draft) {
    const required = draft.kind === 'payment' ? ['received'] : ['days', 'rate', 'received'];
    const missing = required.filter(key => String(draft[key] ?? '').trim() === '');
    if (missing.length === 1) result.patch[missing[0]] = simple;
    else result.warnings.push('Please say whether this number is days, a daily rate or payment received.');
  }
  if (/(?:lagbhag|shayad|around|maybe|approximately|approx\b|about\b|roughly|kareeb|pata nahi|yaad nahi|not sure|don'?t (?:know|remember)|लगभग|शायद|करीब|पता नहीं|याद नहीं)/iu.test(text)
    || /\d+(?:\.\d+)?\s*(?:-|\b(?:to|or|and|aur|ya)\b|से|या|और)\s*\d/iu.test(text)) {
    delete result.patch.days; delete result.patch.rate; delete result.patch.received;
    result.warnings.push('I heard an estimate, range or multiple amounts. Enter and confirm one exact work/payment account.');
  }
  if (/(?:\$|€|£|dollars?|euros?|pounds?|usd|eur)|(?:-\s*\d|minus\b|negative\b|माइनस)/iu.test(text)) {
    delete result.patch.days; delete result.patch.rate; delete result.patch.received;
    result.warnings.push('Only non-negative amounts in Indian rupees are supported. Please check the fields.');
  }
  if (rates.length > 1 && !correction || receipts.length > 1 && !correction) {
    const values = new Set((rates.length > 1 ? rates : receipts).map(item => item.value));
    if (values.size > 1) {
      delete result.patch.days; delete result.patch.rate; delete result.patch.received;
      result.warnings.push('I heard multiple amounts for the same field. Please split the entries or correct the fields explicitly.');
    }
  }
  const hasFields = ['days', 'rate', 'received'].some(key => key in result.patch);
  result.intent = correction ? 'correction' : hasFields ? 'entry' : 'unknown';
  if (!hasFields && !result.warnings.length) result.warnings.push('I could not safely understand the amounts. Use days, daily rate and payment received, or fill the fields below.');
  return result;
}
