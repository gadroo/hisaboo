// Dialogue over ONE business draft, one missing-field question at a time. It consumes transcripts (spoken or typed) and
// returns { reply, ask, action }. It holds a draft and the digest the person has been shown; it has no store and no
// confirm: action 'confirm' is emitted only when a digest from a displayed preview matches an unchanged, complete draft,
// and the screen then calls the book itself. Speech can therefore never post anything on its own.
import { interpretBusiness, findNamed } from './intent.js';
import { directionLabel } from './statements.js';
import { formatMoney, formatQty3 } from '../money.js';
import { emptyLine } from './plan.js';

const TEXT = {
  'en-IN': {
    askParty: { sale: 'Which customer is this sale for?', purchase: 'Which supplier is this bill from?', receipt: 'Which customer paid you?', payment: 'Which supplier did you pay?' },
    askItem: 'What item was it?', askQty: 'How much quantity? Say a number with a unit.', askRate: 'What is the price per unit? I will not guess it.', askPaid: { sale: 'How much was received now? Say zero if nothing.', purchase: 'How much was paid now? Say zero if nothing.' }, askAmount: 'What is the amount?',
    review: 'Please check the details on screen. Say yes to save, or tell me what to change.', needReview: 'Let me show you the details first. Check them on screen, then say yes.',
    saved: 'Saved.', cancelled: 'Cancelled. Nothing was saved.', discarded: 'Draft cleared. Nothing was saved.', unknown: 'I could not safely understand that. Use the form, or say a sale, purchase, receipt or payment.',
    busyDraft: 'Finish or discard the current draft first.', whichField: 'Which field is that number for: quantity, price, amount received?', noParty: 'I do not know that party. Pick one from the list.', noBalanceParty: 'Which party do you mean?', nothingToConfirm: 'There is nothing to save yet.',
    owesYou: n => `${n} owes you`, youOwe: n => `You owe ${n}`, settled: 'is settled', advCust: n => `has paid ${n} in advance`, advSup: n => `you have paid ${n} in advance`,
  },
  'hi-IN': {
    askParty: { sale: 'यह बिक्री किस ग्राहक को हुई?', purchase: 'यह माल किस सप्लायर से आया?', receipt: 'किस ग्राहक से पैसे मिले?', payment: 'किस सप्लायर को पैसे दिए?' },
    askItem: 'कौन सा सामान था?', askQty: 'कितनी मात्रा? इकाई के साथ संख्या बोलें।', askRate: 'एक इकाई का दाम क्या है? मैं अंदाज़ा नहीं लगाऊँगा।', askPaid: { sale: 'अभी कितने रुपये मिले? कुछ नहीं तो शून्य बोलें।', purchase: 'अभी कितने रुपये दिए? कुछ नहीं तो शून्य बोलें।' }, askAmount: 'रकम कितनी है?',
    review: 'स्क्रीन पर details जाँचिए। सेव के लिए हाँ बोलें, या बदलाव बताएँ।', needReview: 'पहले details दिखाता हूँ। स्क्रीन पर जाँचें, फिर हाँ बोलें।',
    saved: 'सेव हो गया।', cancelled: 'रद्द। कुछ सेव नहीं हुआ।', discarded: 'ड्राफ्ट हटा दिया। कुछ सेव नहीं हुआ।', unknown: 'यह मैं सुरक्षित रूप से समझ नहीं पाया। फ़ॉर्म भरें, या बिक्री, खरीद, रसीद या भुगतान बोलें।',
    busyDraft: 'पहले मौजूदा ड्राफ्ट पूरा करें या हटाएँ।', whichField: 'यह संख्या किसके लिए है: मात्रा, दाम या मिली रकम?', noParty: 'यह पार्टी मुझे नहीं पता। सूची से चुनें।', noBalanceParty: 'किस पार्टी का हिसाब?', nothingToConfirm: 'अभी सेव करने के लिए कुछ नहीं है।',
    owesYou: n => `${n} आपको देना है`, youOwe: n => `आपको ${n} देना है`, settled: 'का हिसाब बराबर है', advCust: n => `ने ${n} एडवांस दिया है`, advSup: n => `आपने ${n} एडवांस दिया है`,
  },
};
const LEADING_CORRECTION = /^(?:no|nahi|nahin|actually|sorry|correction|नहीं|गलत|सुधार)\b[\s,.:;-]*/iu;
const money = paise => formatMoney(Math.abs(paise));

export class VoiceFlow {
  constructor({ view, newDraft, language = 'hi-IN' }) { Object.assign(this, { viewOf: view, newDraft, language }); this.reset(); }
  get t() { return TEXT[this.language] || TEXT['en-IN']; }
  setLanguage(language) { this.language = language; }
  reset() { this.draft = null; this.ask = null; this.reviewedDigest = null; this.generation = 0; }
  // Anything that changes the draft (typed or spoken) withdraws the previous review.
  touch() { this.reviewedDigest = null; this.generation += 1; }
  adopt(draft) { this.draft = draft; this.ask = null; this.touch(); }
  setReviewed(digest) { this.reviewedDigest = digest || null; }

  missing() {
    const d = this.draft;
    if (!d) return null;
    if (!d.partyId) return 'party';
    if (d.kind === 'receipt' || d.kind === 'payment') return String(d.amount).trim() === '' ? 'amount' : null;
    const line = d.lines[0];
    if (!line || !line.name) return 'item';
    if (!line.qty) return 'qty';
    if (line.rate === '' || line.rate == null) return 'rate';
    if (d.lines.length === 1 && String(d.paidNow).trim() === '' && !d.targetId) return 'paidNow';
    return null;
  }

  question(field) {
    const t = this.t;
    return { party: t.askParty[this.draft.kind], item: t.askItem, qty: t.askQty, rate: t.askRate, paidNow: t.askPaid[this.draft.kind] || t.askPaid.sale, amount: t.askAmount }[field];
  }

  respond(reply, extra = {}) {
    this.ask = this.missing();
    return { reply, ask: this.ask, action: null, draft: this.draft, ...extra };
  }

  next(prefix = '') {
    this.ask = this.missing();
    if (this.ask) return { reply: `${prefix}${this.question(this.ask)}`.trim(), ask: this.ask, action: null, draft: this.draft };
    return { reply: `${prefix}${this.t.review}`.trim(), ask: null, action: 'review', draft: this.draft };
  }

  describeBalance(partyId, role) {
    const view = this.viewOf();
    const party = view.get(partyId);
    const pos = view.position(partyId);
    const roles = role ? [role] : party.latest.data.roles;
    const t = this.t;
    const parts = roles.map(r => {
      const b = pos[r].balancePaise;
      const label = directionLabel(r, b);
      if (b === 0) return `${party.latest.data.name} ${t.settled} (${r})`;
      if (r === 'customer') return b > 0 ? `${party.latest.data.name}: ${t.owesYou(money(b))}` : `${party.latest.data.name} ${t.advCust(money(b))}`;
      return b > 0 ? `${t.youOwe(money(b))} (${party.latest.data.name})` : `${t.advSup(money(b))} (${party.latest.data.name})`;
    });
    return { text: parts.join('; '), roles };
  }

  handle(input) {
    const view = this.viewOf();
    const parties = view.parties();
    const items = view.items();
    let text = String(input ?? '').trim();
    const corrected = LEADING_CORRECTION.test(text) && !/^(?:no|nahi|nahin|नहीं)$/i.test(text);
    if (corrected) text = text.replace(LEADING_CORRECTION, '');
    const heard = interpretBusiness(text, { parties, items });
    const t = this.t;

    if (heard.intent === 'discard') { this.reset(); return { reply: t.discarded, ask: null, action: 'discard', draft: null }; }
    if (heard.intent === 'cancel') {
      if (!this.draft) return { reply: t.cancelled, ask: null, action: null, draft: null };
      this.reset(); return { reply: t.cancelled, ask: null, action: 'discard', draft: null };
    }
    if (heard.intent === 'balance') {
      const partyId = heard.partyId;
      if (!partyId) return { reply: heard.warnings[0] || t.noBalanceParty, ask: this.ask, action: null, draft: this.draft };
      const { text: balance } = this.describeBalance(partyId, heard.balanceRole);
      return { reply: balance, ask: this.ask, action: 'balance', draft: this.draft, balance: { partyId, role: heard.balanceRole } };
    }
    if (heard.intent === 'confirm') {
      if (!this.draft || this.missing()) return this.draft ? this.next() : { reply: t.nothingToConfirm, ask: null, action: null, draft: null };
      if (!this.reviewedDigest) return { reply: t.needReview, ask: null, action: 'review', draft: this.draft };
      return { reply: t.saved, ask: null, action: 'confirm', digest: this.reviewedDigest, generation: this.generation, draft: this.draft };
    }
    const freeAnswer = heard.intent === 'unknown' && this.draft && ['item', 'party'].includes(this.ask);
    if (heard.intent === 'unknown' && !freeAnswer) return this.respond(heard.warnings[0] || t.unknown);

    if (['sale', 'purchase', 'receipt', 'payment'].includes(heard.intent)) {
      if (this.draft && this.draft.kind !== heard.intent) return this.respond(t.busyDraft);
      if (this.draft && this.draft.partyId && heard.partyId && heard.partyId !== this.draft.partyId) return this.respond(t.busyDraft);
      this.draft ||= this.newDraft(heard.intent, { source: 'voice', origin: 'voice flow' });
      this.touch();
      if (heard.partyId) this.draft.partyId = heard.partyId;
      if (heard.patch.amount) this.draft.amount = heard.patch.amount;
      if (this.draft.kind === 'sale' || this.draft.kind === 'purchase') {
        const line = this.draft.lines[0] || (this.draft.lines[0] = emptyLine());
        if (heard.line.qty) { line.qty = heard.line.qty; if (heard.line.unit) line.unit = heard.line.unit; }
        if (heard.line.rate) line.rate = heard.line.rate;
        if (heard.line.itemId) this.applyItem(line, heard.line.itemId);
        if (heard.patch.paidNow !== undefined) this.draft.paidNow = heard.patch.paidNow;
      }
      return this.next(heard.warnings.length ? `${heard.warnings[0]} ` : '');
    }

    // 'answer': a reply to the pending question, or a spoken correction of a field.
    if (!this.draft) return this.respond(heard.warnings[0] || t.unknown);
    this.touch();
    const field = this.ask;
    const line = this.draft.lines?.[0];
    const filled = [];
    if (heard.partyId && (!this.draft.partyId || corrected || field === 'party')) { this.draft.partyId = heard.partyId; filled.push('party'); }
    if (line) {
      if (heard.line.itemId) { this.applyItem(line, heard.line.itemId); filled.push('item'); }
      if (heard.line.qty) { line.qty = heard.line.qty; if (heard.line.unit) line.unit = heard.line.unit; filled.push('qty'); }
      if (heard.line.rate) { line.rate = heard.line.rate; filled.push('rate'); }
      if (heard.patch.paidNow !== undefined) { this.draft.paidNow = heard.patch.paidNow; filled.push('paidNow'); }
    }
    if (heard.patch.amount) { this.draft.amount = heard.patch.amount; filled.push('amount'); }
    if (heard.line.bare !== undefined) {
      if (!field || corrected) return this.respond(t.whichField);
      if (field === 'qty') line.qty = heard.line.bare;
      else if (field === 'rate') line.rate = heard.line.bare;
      else if (field === 'paidNow') this.draft.paidNow = heard.line.bare;
      else if (field === 'amount') this.draft.amount = heard.line.bare;
      else return this.respond(t.whichField);
      filled.push(field);
    }
    if (!filled.length) {
      const raw = String(text).trim();
      if (field === 'item' && line && raw && raw.length <= 120 && !/\d/.test(raw)) { line.name = raw; line.itemId = ''; filled.push('item'); }
      else if (field === 'party') return this.respond(t.noParty);
    }
    if (!filled.length) return this.respond(heard.warnings[0] || t.unknown);
    return this.next();
  }

  applyItem(line, itemId) {
    const item = this.viewOf().get(itemId);
    if (!item) return;
    line.itemId = itemId; line.name = item.latest.data.name;
    if (!line.unit || line.unit === 'pcs') line.unit = item.latest.data.unit;
    const price = this.draft.kind === 'sale' ? item.latest.data.salePaise : item.latest.data.purchasePaise;
    // A saved catalog price is only shown as a prefill on the review screen; the person must still say or accept it.
    if (!line.rate && price != null) { line.rate = `${Math.floor(price / 100)}.${String(price % 100).padStart(2, '0')}`; line.rateFromCatalog = true; }
  }
}
export { formatQty3 };
