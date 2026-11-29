// Draft → planned journal entries. Pure and synchronous: given the current View it either returns
// the exact entries a confirmation would write, or a field-keyed error map. Preview and confirm
// both call planDraft, so what a person reviews is what is saved. Voice, OCR and import only ever
// build drafts; they never reach confirm.
import { MAX_PAISE, nameKey, parsePercentBp, parseQty3, parseRupees, parseSignedQty3, todayISO, validISODate } from '../money.js';
import { computeTotals, normalizeLine } from './calc.js';
import { ADJUST_REASONS } from './journal.js';

const uuid = () => globalThis.crypto.randomUUID();
const clean = (value, max) => String(value ?? '').trim().replace(/[ \t]+/g, ' ').slice(0, max + 1);

export const DRAFT_KINDS = ['sale', 'purchase', 'receipt', 'payment', 'refund', 'party', 'item', 'stockAdjust', 'profile', 'void'];
const DEFAULTS = {
  party: () => ({ name: '', customer: true, supplier: false, phone: '', address: '', taxId: '', note: '', allowDuplicateName: false }),
  item: () => ({ name: '', unit: 'pcs', salePrice: '', purchasePrice: '', tax: '', hsn: '', tracked: false, openingQty: '', note: '', allowDuplicateName: false }),
  sale: () => ({ partyId: '', date: todayISO(), lines: [], amount: '', paidNow: '', payMode: '', reference: '', note: '', allowNegativeStock: false }),
  purchase: () => ({ partyId: '', date: todayISO(), lines: [], amount: '', paidNow: '', payMode: '', reference: '', note: '', allowNegativeStock: false }),
  receipt: () => ({ partyId: '', date: todayISO(), amount: '', allocMode: 'oldest', allocations: [], mode: '', note: '' }),
  payment: () => ({ partyId: '', date: todayISO(), amount: '', allocMode: 'oldest', allocations: [], mode: '', note: '' }),
  refund: () => ({ partyId: '', role: 'customer', date: todayISO(), amount: '', note: '' }),
  stockAdjust: () => ({ itemId: '', date: todayISO(), qty: '', reason: 'count', note: '', allowNegativeStock: false }),
  profile: () => ({ name: '', address: '', phone: '', taxId: '', invoicePrefix: 'INV', note: '' }),
  void: () => ({ reason: '', allowNegativeStock: false }),
};
export const emptyLine = () => ({ itemId: '', name: '', unit: 'pcs', qty: '', rate: '', discount: '', tax: '', hsn: '' });

export function newBizDraft(kind, overrides = {}) {
  if (!DRAFT_KINDS.includes(kind)) throw new Error('Unknown draft type.');
  return { id: uuid(), targetId: null, baseRevision: 0, kind, source: 'manual', origin: '', ...DEFAULTS[kind](), ...overrides };
}

// A draft that edits an existing document starts from its latest saved values, as text.
export function editDraft(view, docId) {
  const doc = view.get(docId);
  if (!doc) throw new Error('That record was not found.');
  const data = doc.latest.data;
  const base = { targetId: doc.docId, baseRevision: doc.latest.revision };
  const rupees = paise => (paise == null ? '' : `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}`);
  const qty = qty3 => `${Math.floor(Math.abs(qty3) / 1000)}.${String(Math.abs(qty3) % 1000).padStart(3, '0')}`.replace(/\.?0+$/, '');
  if (doc.latest.status === 'void') throw new Error('A void document cannot be edited.');
  switch (doc.kind) {
    case 'party': return newBizDraft('party', { ...base, name: data.name, customer: data.roles.includes('customer'), supplier: data.roles.includes('supplier'), phone: data.phone, address: data.address, taxId: data.taxId, note: data.note });
    case 'item': return newBizDraft('item', { ...base, name: data.name, unit: data.unit, salePrice: rupees(data.salePaise), purchasePrice: rupees(data.purchasePaise), tax: data.taxBp == null ? '' : String(data.taxBp / 100), hsn: data.hsn, tracked: data.tracked, note: data.note });
    case 'sale': case 'purchase': return newBizDraft(doc.kind, { ...base, partyId: data.partyId, date: data.date, reference: data.reference, note: data.note, amount: data.amountOnly ? rupees(data.totalPaise) : '', paidNow: '0', allowNegativeStock: data.allowNegativeStock, lines: data.lines.map(line => ({ itemId: line.itemId || '', name: line.name, unit: line.unit, qty: qty(line.qty3), rate: rupees(line.ratePaise), discount: line.discountBp != null ? `${line.discountBp / 100}%` : line.discountPaise ? rupees(line.discountPaise) : '', tax: line.taxBp == null ? '' : String(line.taxBp / 100), hsn: line.hsn })) });
    case 'receipt': case 'payment': return newBizDraft(doc.kind, { ...base, partyId: data.partyId, date: data.date, amount: rupees(data.amountPaise), allocMode: 'manual', allocations: data.allocations.map(a => ({ docId: a.docId, amount: rupees(a.paise) })), mode: data.mode, note: data.note });
    case 'refund': return newBizDraft('refund', { ...base, partyId: data.partyId, role: data.role, date: data.date, amount: rupees(data.amountPaise), note: data.note });
    case 'stockAdjust': return newBizDraft('stockAdjust', { ...base, itemId: data.itemId, date: data.date, qty: `${data.deltaQty3 < 0 ? '-' : ''}${qty(data.deltaQty3)}`, reason: data.reason, note: data.note, allowNegativeStock: data.allowNegativeStock });
    case 'profile': return newBizDraft('profile', { ...base, ...data });
    default: throw new Error('That record cannot be edited.');
  }
}

const entry = (docId, kind, data, extra = {}) => ({ docId, kind, status: 'active', data, suffix: '', ...extra });
const common = draft => ({ source: ['manual', 'voice', 'ocr', 'import'].includes(draft.source) ? draft.source : 'manual', origin: clean(draft.origin, 120).slice(0, 120) });

// Open (unpaid) documents for oldest-first allocation, excluding what `excludeReceiptId` already allocates.
function openDocs(view, partyId, invoiceKind, excludeReceiptId) {
  const own = new Map();
  const prior = excludeReceiptId ? view.get(excludeReceiptId) : null;
  if (prior && view.active(prior)) for (const alloc of prior.latest.data.allocations) own.set(alloc.docId, (own.get(alloc.docId) || 0) + alloc.paise);
  const open = [];
  for (const doc of view.list(invoiceKind, { includeVoid: false })) {
    if (doc.latest.data.partyId !== partyId) continue;
    const left = view.outstanding(doc.docId) + (own.get(doc.docId) || 0);
    if (left > 0) open.push({ docId: doc.docId, number: doc.latest.data.number, date: doc.latest.data.date, outstandingPaise: left });
  }
  return open.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
}

function checkParty(view, draft, role, errors) {
  const party = view.get(draft.partyId);
  if (!party || party.kind !== 'party') { errors.partyId = `Choose the ${role}.`; return null; }
  if (!party.latest.data.roles.includes(role)) errors.partyId = `${party.latest.data.name} is not a ${role}. Edit the party to add that role.`;
  return party;
}
function checkDate(draft, errors) {
  if (!validISODate(String(draft.date ?? ''))) errors.date = 'Choose a valid date.';
  return String(draft.date ?? '');
}
function target(view, draft, kind, errors) {
  if (!draft.targetId) { if (draft.baseRevision !== 0) errors._ = 'The draft identity is invalid.'; return null; }
  const doc = view.get(draft.targetId);
  if (!doc || doc.kind !== kind) { errors._ = 'The record being corrected was not found.'; return null; }
  if (doc.latest.status === 'void') errors._ = 'A void document cannot be changed.';
  else if (doc.latest.revision !== draft.baseRevision) errors._ = 'This record changed in another tab. Reload it before correcting it.';
  return doc;
}

function planLines(draft, view, errors, warnings) {
  const lines = [];
  (draft.lines || []).forEach((raw, index) => {
    const item = raw.itemId ? view.get(raw.itemId) : null;
    if (raw.itemId && (!item || item.kind !== 'item')) { errors[`lines.${index}.itemId`] = 'This item is not in the catalog.'; return; }
    const out = normalizeLine({ ...raw, tracked: item ? item.latest.data.tracked : false }, index);
    Object.assign(errors, out.errors);
    lines.push(out.line);
    if (item && !raw.tax && item.latest.data.taxBp != null && raw.tax === undefined) warnings.push(`“${out.line.name}” has a saved tax rate; it was not applied because the line has no tax entered.`);
  });
  if (lines.length > 200) errors.lines = 'A document can have at most 200 lines.';
  return lines;
}

function planInvoice(draft, view, kind) {
  const errors = {}; const warnings = []; const entries = [];
  const role = kind === 'sale' ? 'customer' : 'supplier';
  const existing = target(view, draft, kind, errors);
  const party = checkParty(view, draft, role, errors);
  const date = checkDate(draft, errors);
  const lines = planLines(draft, view, errors, warnings);
  const amountOnly = lines.length === 0;
  let totalPaise = 0;
  let totals = null;
  if (amountOnly) {
    try { totalPaise = parseRupees(draft.amount); if (!totalPaise) throw new Error(); } catch { errors.amount = 'Add item lines, or enter the total amount for an amount-only entry.'; }
    warnings.push('Amount-only entry: no items, so no stock changes.');
  } else if (!Object.keys(errors).some(key => key.startsWith('lines.'))) {
    try { totals = computeTotals(lines); totalPaise = totals.totalPaise; } catch (error) { errors.lines = error.message; }
  }
  const reference = clean(draft.reference, 40);
  if (reference.length > 40) errors.reference = 'Reference is at most 40 characters.';
  const note = String(draft.note ?? '').trim();
  if (note.length > 300) errors.note = 'Keep the note under 300 characters.';
  let paidNow = 0;
  if (!draft.targetId) {
    try { paidNow = parseRupees(draft.paidNow); if (paidNow > totalPaise && !errors.amount && !errors.lines) errors.paidNow = 'The amount received now is more than the total. Record any extra as a separate receipt.'; }
    catch { errors.paidNow = kind === 'sale' ? 'Enter the amount received now; use 0 if nothing was received. It is never guessed.' : 'Enter the amount paid now; use 0 if nothing was paid. It is never guessed.'; }
  }
  const base = { number: '', date, partyId: party ? party.docId : '', partyName: party ? party.latest.data.name : '', lines: lines.map(line => ({ ...line, tracked: Boolean(line.itemId && line.tracked) })), amountOnly, totalPaise, reference, note, allowNegativeStock: Boolean(draft.allowNegativeStock), ...common(draft) };
  if (draft.allowNegativeStock) warnings.push('Negative stock is explicitly allowed for this document.');
  const docId = existing ? existing.docId : draft.id;
  entries.push(entry(docId, kind, base, { isNew: !existing }));
  if (!existing && paidNow > 0 && !Object.keys(errors).length) {
    entries.push(entry(`${docId}:r`, kind === 'sale' ? 'receipt' : 'payment', { number: '', date, partyId: base.partyId, partyName: base.partyName, amountPaise: paidNow, allocations: [{ docId, paise: paidNow }], mode: clean(draft.payMode, 40), note: kind === 'sale' ? 'Received with the invoice' : 'Paid with the bill', linkedDocId: docId, ...common(draft) }, { suffix: 'r', isNew: true }));
  }
  return { errors, warnings, entries, summary: { kind, partyName: base.partyName, date, lines: base.lines, totals, totalPaise, paidNowPaise: paidNow, balanceDuePaise: totalPaise - paidNow, amountOnly, editing: Boolean(existing), reference, note } };
}

function planMoney(draft, view, kind) {
  const errors = {}; const warnings = []; const entries = [];
  const role = kind === 'receipt' ? 'customer' : 'supplier';
  const invoiceKind = kind === 'receipt' ? 'sale' : 'purchase';
  const existing = target(view, draft, kind, errors);
  const party = checkParty(view, draft, role, errors);
  const date = checkDate(draft, errors);
  let amount = 0;
  try { amount = parseRupees(draft.amount); if (!amount) throw new Error(); } catch { errors.amount = kind === 'receipt' ? 'Enter the amount received, above zero.' : 'Enter the amount paid, above zero.'; }
  const docId = existing ? existing.docId : draft.id;
  const allocations = [];
  if (party && !errors.partyId) {
    const open = openDocs(view, party.docId, invoiceKind, existing ? existing.docId : null);
    if (draft.allocMode === 'oldest') {
      let left = amount;
      for (const doc of open) { if (left <= 0) break; const take = Math.min(left, doc.outstandingPaise); allocations.push({ docId: doc.docId, paise: take }); left -= take; }
    } else if (draft.allocMode === 'manual') {
      let used = 0;
      (draft.allocations || []).forEach((raw, index) => {
        let paise = 0;
        try { paise = parseRupees(raw.amount); } catch { errors[`allocations.${index}`] = 'Enter an amount in rupees.'; return; }
        if (!paise) return;
        const doc = open.find(item => item.docId === raw.docId);
        if (!doc) errors[`allocations.${index}`] = 'This document is not open for this party.';
        else if (paise > doc.outstandingPaise) errors[`allocations.${index}`] = `${doc.number} has only ${doc.outstandingPaise / 100} outstanding.`;
        else { allocations.push({ docId: raw.docId, paise }); used += paise; }
      });
      if (used > amount) errors.allocations = 'The allocations add up to more than the amount.';
    } else if (draft.allocMode !== 'none') errors.allocMode = 'Choose how to apply this amount.';
  }
  const allocated = allocations.reduce((total, item) => total + item.paise, 0);
  const unallocated = amount - allocated;
  if (!errors.amount && !errors.allocations && unallocated > 0) warnings.push(role === 'customer' ? `${unallocated / 100} will stay as an advance / unallocated credit from this customer.` : `${unallocated / 100} will stay as an advance paid to this supplier.`);
  const note = String(draft.note ?? '').trim();
  if (note.length > 300) errors.note = 'Keep the note under 300 characters.';
  const data = { number: '', date, partyId: party ? party.docId : '', partyName: party ? party.latest.data.name : '', amountPaise: amount, allocations, mode: clean(draft.mode, 40), note, linkedDocId: existing ? existing.latest.data.linkedDocId : null, ...common(draft) };
  entries.push(entry(docId, kind, data, { isNew: !existing }));
  return { errors, warnings, entries, summary: { kind, partyName: data.partyName, date, amountPaise: amount, allocations, allocatedPaise: allocated, unallocatedPaise: unallocated, editing: Boolean(existing), note, mode: data.mode } };
}

function planRefund(draft, view) {
  const errors = {}; const warnings = [];
  const existing = target(view, draft, 'refund', errors);
  const role = ['customer', 'supplier'].includes(draft.role) ? draft.role : 'customer';
  const party = checkParty(view, draft, role, errors);
  const date = checkDate(draft, errors);
  let amount = 0;
  try { amount = parseRupees(draft.amount); if (!amount) throw new Error(); } catch { errors.amount = 'Enter the cash actually refunded, above zero.'; }
  if (party && !errors.partyId && !errors.amount) {
    const side = view.position(party.docId)[role];
    const held = Math.max(0, -side.balancePaise) + (existing && view.active(existing) ? existing.latest.data.amountPaise : 0);
    if (amount > held) errors.amount = role === 'customer' ? 'This is more than the advance/credit held for this customer. A refund only returns money you hold.' : 'This is more than the advance you paid this supplier.';
  }
  const data = { number: '', date, partyId: party ? party.docId : '', partyName: party ? party.latest.data.name : '', role, amountPaise: amount, note: String(draft.note ?? '').trim(), ...common(draft) };
  if (data.note.length > 300) errors.note = 'Keep the note under 300 characters.';
  return { errors, warnings, entries: [entry(existing ? existing.docId : draft.id, 'refund', data, { isNew: !existing })], summary: { kind: 'refund', partyName: data.partyName, role, amountPaise: amount, date } };
}

function planParty(draft, view) {
  const errors = {}; const warnings = [];
  const existing = target(view, draft, 'party', errors);
  const name = clean(draft.name, 120);
  if (!name || name.length > 120 || /[\u0000-\u001f]/.test(name)) errors.name = 'Enter a name, at most 120 characters.';
  const roles = [draft.customer && 'customer', draft.supplier && 'supplier'].filter(Boolean);
  if (!roles.length) errors.roles = 'Choose customer, supplier or both.';
  const phone = clean(draft.phone, 30); const address = String(draft.address ?? '').trim(); const taxId = clean(draft.taxId, 40); const note = String(draft.note ?? '').trim();
  if (phone.length > 30) errors.phone = 'Phone is at most 30 characters.';
  if (address.length > 300) errors.address = 'Address is at most 300 characters.';
  if (taxId.length > 40) errors.taxId = 'Tax ID is at most 40 characters.';
  if (note.length > 300) errors.note = 'Note is at most 300 characters.';
  if (!errors.name) {
    const same = view.partiesNamed(name).filter(doc => doc.docId !== (existing && existing.docId));
    if (same.length) {
      warnings.push(`A party named “${name}” already exists (${same.length}). Spellings in Hindi and Latin letters are treated as different people; nothing is merged for you.`);
      if (draft.allowDuplicateName !== true) errors.name = `A party named “${name}” already exists. Open it instead, or tick “Create another with the same name”.`;
    }
  }
  const data = { name, roles, phone, address, taxId, note, ...common(draft) };
  return { errors, warnings, entries: [entry(existing ? existing.docId : draft.id, 'party', data, { isNew: !existing })], summary: { kind: 'party', name, roles, editing: Boolean(existing) } };
}

function planItem(draft, view) {
  const errors = {}; const warnings = []; const entries = [];
  const existing = target(view, draft, 'item', errors);
  const name = clean(draft.name, 120);
  if (!name || name.length > 120 || /[\u0000-\u001f]/.test(name)) errors.name = 'Enter an item name, at most 120 characters.';
  const unit = clean(draft.unit, 16) || 'pcs';
  if (unit.length > 16) errors.unit = 'Unit is at most 16 characters.';
  const money = (value, key) => { if (String(value ?? '').trim() === '') return null; try { return parseRupees(value); } catch { errors[key] = 'Enter a price in rupees, at most two decimals, or leave it blank.'; return null; } };
  const salePaise = money(draft.salePrice, 'salePrice');
  const purchasePaise = money(draft.purchasePrice, 'purchasePrice');
  let taxBp = null;
  if (String(draft.tax ?? '').trim()) { try { taxBp = parsePercentBp(String(draft.tax).trim().replace(/%$/, '')); } catch { errors.tax = 'Enter a percentage like 5 or 12.5, or leave it blank.'; } }
  const hsn = String(draft.hsn ?? '').trim();
  if (hsn && !/^[0-9A-Za-z]{2,10}$/.test(hsn)) errors.hsn = 'HSN/SAC is saved exactly as typed: 2 to 10 letters or digits.';
  const tracked = Boolean(draft.tracked);
  if (existing && existing.latest.data.tracked !== tracked) errors.tracked = 'Stock tracking cannot change after the item is created.';
  let opening = 0;
  if (String(draft.openingQty ?? '').trim() && String(draft.openingQty).trim() !== '0') {
    if (existing) errors.openingQty = 'Use “Adjust stock” to change stock of an existing item.';
    else if (!tracked) errors.openingQty = 'Opening stock needs “Track stock” turned on.';
    else { try { opening = parseQty3(draft.openingQty); } catch (error) { errors.openingQty = error.message; } }
  }
  const note = String(draft.note ?? '').trim();
  if (note.length > 300) errors.note = 'Note is at most 300 characters.';
  if (!errors.name) {
    const same = view.itemsNamed(name).filter(doc => doc.docId !== (existing && existing.docId));
    if (same.length) { warnings.push(`An item named “${name}” already exists.`); if (draft.allowDuplicateName !== true) errors.name = `An item named “${name}” already exists. Open it instead, or tick “Create another with the same name”.`; }
  }
  const docId = existing ? existing.docId : draft.id;
  entries.push(entry(docId, 'item', { name, unit, salePaise, purchasePaise, taxBp, hsn, tracked, note, ...common(draft) }, { isNew: !existing }));
  if (opening) entries.push(entry(`${docId}:open`, 'stockAdjust', { date: String(draft.date || todayISO()), itemId: docId, itemName: name, deltaQty3: opening, reason: 'opening', note: 'Opening stock entered when the item was created', allowNegativeStock: false, ...common(draft) }, { suffix: 'open', isNew: true }));
  if (taxBp != null) warnings.push('Tax rate and HSN are saved exactly as you typed them. hisaboo does not check them against any tax rules.');
  return { errors, warnings, entries, summary: { kind: 'item', name, unit, tracked, openingQty3: opening, editing: Boolean(existing) } };
}

function planAdjust(draft, view) {
  const errors = {}; const warnings = [];
  const existing = target(view, draft, 'stockAdjust', errors);
  const item = view.get(draft.itemId);
  if (!item || item.kind !== 'item') errors.itemId = 'Choose the item.';
  else if (!item.latest.data.tracked) errors.itemId = 'This item does not track stock. Create it with “Track stock” to adjust it.';
  const date = checkDate(draft, errors);
  let delta = 0;
  try { delta = parseSignedQty3(draft.qty); } catch (error) { errors.qty = String(draft.qty ?? '').trim() === '' ? 'Enter how much to add (e.g. 5) or remove (e.g. -2).' : error.message; }
  if (!ADJUST_REASONS.includes(draft.reason)) errors.reason = 'Choose a reason.';
  const note = String(draft.note ?? '').trim();
  if (note.length > 300) errors.note = 'Keep the note under 300 characters.';
  const data = { date, itemId: item ? item.docId : '', itemName: item ? item.latest.data.name : '', deltaQty3: delta, reason: draft.reason, note, allowNegativeStock: Boolean(draft.allowNegativeStock), ...common(draft) };
  return { errors, warnings, entries: [entry(existing ? existing.docId : draft.id, 'stockAdjust', data, { isNew: !existing })], summary: { kind: 'stockAdjust', itemName: data.itemName, deltaQty3: delta, reason: data.reason, date } };
}

function planProfile(draft, view) {
  const errors = {}; const warnings = [];
  const existing = view.get('profile');
  if (existing && draft.baseRevision !== existing.latest.revision) errors._ = 'The business profile changed in another tab. Reload it first.';
  if (!existing && draft.baseRevision !== 0) errors._ = 'The draft identity is invalid.';
  const name = clean(draft.name, 80);
  if (!name || name.length > 80) errors.name = 'Enter the business name, at most 80 characters.';
  const prefix = String(draft.invoicePrefix ?? '').trim();
  if (!/^[A-Za-z0-9]{1,8}$/.test(prefix)) errors.invoicePrefix = 'Use 1 to 8 letters or digits.';
  const data = { name, address: String(draft.address ?? '').trim(), phone: clean(draft.phone, 30), taxId: clean(draft.taxId, 40), invoicePrefix: prefix, note: String(draft.note ?? '').trim() };
  if (data.address.length > 300) errors.address = 'Address is at most 300 characters.';
  if (data.phone.length > 30) errors.phone = 'Phone is at most 30 characters.';
  if (data.taxId.length > 40) errors.taxId = 'Tax ID is at most 40 characters.';
  if (data.note.length > 300) errors.note = 'Note is at most 300 characters.';
  if (data.taxId) warnings.push('The tax ID is printed as you typed it. hisaboo does not verify it.');
  return { errors, warnings, entries: [entry('profile', 'profile', data, { isNew: !existing })], summary: { kind: 'profile', name } };
}

function planVoid(draft, view) {
  const errors = {}; const warnings = [];
  const doc = view.get(draft.targetId);
  const voidable = ['sale', 'purchase', 'receipt', 'payment', 'refund', 'stockAdjust'];
  if (!doc || !voidable.includes(doc.kind)) { errors._ = 'That record cannot be voided.'; return { errors, warnings, entries: [], summary: { kind: 'void' } }; }
  if (doc.latest.status === 'void') errors._ = 'This document is already void. Nothing was changed.';
  else if (doc.latest.revision !== draft.baseRevision) errors._ = 'This record changed in another tab. Reload it before voiding.';
  const reason = clean(draft.reason, 200);
  if (!reason || reason.length > 200) errors.reason = 'Give a short reason (up to 200 characters). It is kept in the history.';
  const data = { ...JSON.parse(JSON.stringify(doc.latest.data)) };
  if ('allowNegativeStock' in data) data.allowNegativeStock = Boolean(draft.allowNegativeStock);
  const paid = doc.kind === 'sale' || doc.kind === 'purchase' ? view.allocated(doc.docId) : 0;
  if (paid > 0) warnings.push(doc.kind === 'sale'
    ? `${paid / 100} was received against this invoice. Voiding it does NOT refund that money: it stays on the customer's account as credit until you apply it to another invoice or record a refund.`
    : `${paid / 100} was paid against this bill. Voiding it does NOT return that money: it stays as an advance with the supplier until you apply it or record a refund.`);
  if (doc.kind === 'sale' || doc.kind === 'purchase') warnings.push(doc.kind === 'sale' ? 'Stock for this invoice is put back.' : 'Stock from this bill is taken out again.');
  if (doc.kind === 'receipt' || doc.kind === 'payment') warnings.push('Voiding this receipt/payment makes the invoices it was applied to outstanding again.');
  return { errors, warnings, entries: [{ docId: doc.docId, kind: doc.kind, status: 'void', data, reason, suffix: '', isNew: false }], summary: { kind: 'void', targetKind: doc.kind, number: doc.latest.data.number || '', paidPaise: paid, reason } };
}

export function planDraft(draft, view) {
  if (!draft || typeof draft !== 'object' || !draft.id || typeof draft.id !== 'string') return { errors: { _: 'The draft identity is invalid.' }, warnings: [], entries: [], summary: {} };
  let plan;
  switch (draft.kind) {
    case 'sale': plan = planInvoice(draft, view, 'sale'); break;
    case 'purchase': plan = planInvoice(draft, view, 'purchase'); break;
    case 'receipt': plan = planMoney(draft, view, 'receipt'); break;
    case 'payment': plan = planMoney(draft, view, 'payment'); break;
    case 'refund': plan = planRefund(draft, view); break;
    case 'party': plan = planParty(draft, view); break;
    case 'item': plan = planItem(draft, view); break;
    case 'stockAdjust': plan = planAdjust(draft, view); break;
    case 'profile': plan = planProfile(draft, view); break;
    case 'void': plan = planVoid(draft, view); break;
    default: return { errors: { _: 'Unknown draft type.' }, warnings: [], entries: [], summary: {} };
  }
  plan.valid = Object.keys(plan.errors).length === 0;
  return plan;
}
export const _internal = { openDocs, MAX_PAISE, nameKey };
