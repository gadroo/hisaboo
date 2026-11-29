// Business journal: entry validation, revision chains and the pure projections built from them.
//
// The journal is the ONLY persisted business fact. Stock, outstanding invoices, party positions
// and statements are folds over each document's latest revision; nothing is stored twice, so
// nothing can drift. Untrusted input (backups, imports) passes through validateEntry, which
// whitelists keys, so unknown or `__proto__`-style fields can never enter the state.
import { MAX_PAISE, MAX_QTY3, nameKey, validISODate } from '../money.js';
import { computeLine } from './calc.js';

export const FORMAT = 'hisaboo-business-v1';
export const KINDS = ['profile', 'party', 'item', 'sale', 'purchase', 'receipt', 'payment', 'refund', 'stockAdjust'];
export const SOURCES = ['manual', 'voice', 'ocr', 'import'];
export const ADJUST_REASONS = ['opening', 'count', 'damage', 'correction', 'other'];
export const MAX_ENTRIES = 200_000;
const SERIES = { sale: 'INV', purchase: 'PUR', receipt: 'RCT', payment: 'PAY', refund: 'RFD' };
// A document number is PREFIX-SERIAL. Canonical serials are zero-padded to 4 digits, then plain digits, and never exceed
// MAX_SERIAL (9 digits), so the next number always fits the 24-character field. All arithmetic on serials is BigInt.
export const MAX_SERIAL = 999_999_999n;
const NUMBER_PATTERN = /^([A-Za-z0-9]{1,8})-(\d{4}|[1-9]\d{4,8})$/;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

// ---------------------------------------------------------------- tiny schema checker
const S = max => v => typeof v === 'string' && v.length <= max && !CONTROL.test(v);
const S1 = max => v => S(max)(v) && v.trim().length > 0;
const I = (min, max) => v => Number.isSafeInteger(v) && v >= min && v <= max;
const N = check => v => v === null || check(v);
const B = v => typeof v === 'boolean';
const D = v => typeof v === 'string' && validISODate(v);
const E = (...values) => v => values.includes(v);
const A = (check, max) => v => Array.isArray(v) && v.length <= max && v.every(check);
const O = schema => v => v && typeof v === 'object' && !Array.isArray(v) && matches(v, schema);
const P = I(0, MAX_PAISE);
const ID = S1(80);

function matches(object, schema) {
  const keys = Object.keys(object);
  if (keys.length !== Object.keys(schema).length) return false;
  return keys.every(key => Object.hasOwn(schema, key) && schema[key](object[key]));
}

const LINE = { itemId: N(ID), name: S1(120), unit: S(16), qty3: I(1, MAX_QTY3), ratePaise: P, discountPaise: P, discountBp: N(I(0, 10000)), taxBp: N(I(0, 10000)), hsn: S(10), tracked: B, grossPaise: P, taxablePaise: P, taxPaise: P, totalPaise: P };
const ALLOC = { docId: ID, paise: I(1, MAX_PAISE) };
const DOC = { number: S1(24), date: D, partyId: ID, partyName: S1(120), lines: A(O(LINE), 200), amountOnly: B, totalPaise: P, reference: S(40), note: S(300), allowNegativeStock: B, source: E(...SOURCES), origin: S(120) };
const MONEY_DOC = { number: S1(24), date: D, partyId: ID, partyName: S1(120), amountPaise: I(1, MAX_PAISE), allocations: A(O(ALLOC), 200), mode: S(40), note: S(300), linkedDocId: N(ID), source: E(...SOURCES), origin: S(120) };
export const SCHEMAS = {
  profile: { name: S(80), address: S(300), phone: S(30), taxId: S(40), invoicePrefix: v => /^[A-Za-z0-9]{1,8}$/.test(v), note: S(300) },
  party: { name: S1(120), roles: v => Array.isArray(v) && v.length >= 1 && v.length <= 2 && new Set(v).size === v.length && v.every(E('customer', 'supplier')), phone: S(30), address: S(300), taxId: S(40), note: S(300), source: E(...SOURCES), origin: S(120) },
  item: { name: S1(120), unit: S(16), salePaise: N(P), purchasePaise: N(P), taxBp: N(I(0, 10000)), hsn: S(10), tracked: B, note: S(300), source: E(...SOURCES), origin: S(120) },
  sale: DOC,
  purchase: DOC,
  receipt: MONEY_DOC,
  payment: MONEY_DOC,
  refund: { number: S1(24), date: D, partyId: ID, partyName: S1(120), role: E('customer', 'supplier'), amountPaise: I(1, MAX_PAISE), note: S(300), source: E(...SOURCES), origin: S(120) },
  stockAdjust: { date: D, itemId: ID, itemName: S1(120), deltaQty3: v => Number.isSafeInteger(v) && v !== 0 && Math.abs(v) <= MAX_QTY3, reason: E(...ADJUST_REASONS), note: S(300), allowNegativeStock: B, source: E(...SOURCES), origin: S(120) },
};
const ENTRY_KEYS = ['v', 'opId', 'docId', 'kind', 'revision', 'previousRevision', 'createdAt', 'status', 'data', 'reason', 'fp'];
const OPTIONAL_KEYS = ['reason', 'fp'];
const fail = message => { throw new Error(message); };

function validateData(kind, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('A saved record has no data.');
  if (!matches(data, SCHEMAS[kind])) fail(`A saved ${kind} record is not valid. No data has been reset.`);
  if (kind === 'sale' || kind === 'purchase') {
    let sum = 0;
    for (const line of data.lines) {
      const figures = computeLine({ qty3: line.qty3, ratePaise: line.ratePaise, discountPaise: line.discountBp == null ? line.discountPaise : null, discountBp: line.discountBp, taxBp: line.taxBp });
      if (figures.grossPaise !== line.grossPaise || figures.discountPaise !== line.discountPaise || figures.taxablePaise !== line.taxablePaise || figures.taxPaise !== line.taxPaise || figures.totalPaise !== line.totalPaise) fail('A saved line does not match its recorded amounts. No data has been reset.');
      sum += line.totalPaise;
    }
    if (data.amountOnly ? data.lines.length !== 0 : data.lines.length === 0) fail('A saved document mixes item lines and an amount-only entry.');
    if (!data.amountOnly && sum !== data.totalPaise) fail('A saved document total does not match its lines. No data has been reset.');
    if (data.totalPaise <= 0 && data.amountOnly) fail('An amount-only entry needs a positive amount.');
  }
  if (kind === 'receipt' || kind === 'payment') {
    const allocated = data.allocations.reduce((total, item) => total + item.paise, 0);
    if (allocated > data.amountPaise) fail('A saved receipt allocates more than it received. No data has been reset.');
    if (new Set(data.allocations.map(item => item.docId)).size !== data.allocations.length) fail('A saved receipt allocates one document twice.');
  }
}

// Why this number cannot be issued or accepted, or '' when it is a canonical number of its series.
export function numberProblem(kind, number) {
  const match = typeof number === 'string' ? NUMBER_PATTERN.exec(number) : null;
  if (!match || BigInt(match[2]) < 1n || BigInt(match[2]) > MAX_SERIAL) return `“${String(number).slice(0, 30)}” is not a valid document number. Numbers look like INV-0001 and stop at 999999999.`;
  if (kind !== 'sale' && match[1] !== SERIES[kind]) return `“${number}” does not belong to the ${SERIES[kind]} series used for ${kind} documents.`;
  return '';
}

// validateEntry + the number rules. Used wherever an entry ENTERS the journal (posting, import, restore). Entries already
// stored by an earlier build are still read with validateEntry alone, so an old book is never made unreadable.
export function validateNewEntry(entry) {
  validateEntry(entry);
  if (Object.hasOwn(SERIES, entry.kind)) {
    const problem = numberProblem(entry.kind, entry.data.number);
    if (problem) fail(problem);
  }
}

export function validateEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('The saved business journal is not valid. No data has been reset.');
  const keys = Object.keys(entry);
  if (keys.some(key => !ENTRY_KEYS.includes(key)) || !ENTRY_KEYS.filter(key => !OPTIONAL_KEYS.includes(key)).every(key => keys.includes(key))) fail('A saved entry has unexpected fields. No data has been reset.');
  if (entry.v !== 1 || !ID(entry.opId) || !ID(entry.docId) || !KINDS.includes(entry.kind) || !Number.isInteger(entry.revision) || entry.revision < 1 || entry.previousRevision !== entry.revision - 1 || !Number.isFinite(Date.parse(entry.createdAt)) || !['active', 'void'].includes(entry.status)) fail('A saved entry header is not valid. No data has been reset.');
  if (entry.reason !== undefined && !S(200)(entry.reason)) fail('A saved reason is not valid.');
  if (entry.fp !== undefined && !/^[0-9a-f]{64}$/.test(entry.fp)) fail('A saved fingerprint is not valid.');
  if (entry.status === 'void' && entry.revision < 2) fail('A document cannot start as void.');
  if (entry.kind === 'profile' && entry.docId !== 'profile') fail('The business profile has an unexpected identity.');
  validateData(entry.kind, entry.data);
}

// docId → { docId, kind, revisions[], latest }. Validates every entry and each revision chain.
export function buildState(entries) {
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) fail('The saved business journal is unreadable.');
  const docs = new Map();
  const ops = new Set();
  for (const entry of entries) {
    validateEntry(entry);
    if (ops.has(entry.opId)) fail('The saved journal contains duplicate operations.');
    ops.add(entry.opId);
    let doc = docs.get(entry.docId);
    if (!doc) { doc = { docId: entry.docId, kind: entry.kind, revisions: [], latest: null }; docs.set(entry.docId, doc); }
    if (doc.kind !== entry.kind) fail('A saved document changes its type.');
    doc.revisions.push(entry);
  }
  for (const doc of docs.values()) {
    doc.revisions.sort((a, b) => a.revision - b.revision);
    doc.revisions.forEach((entry, index) => { if (entry.revision !== index + 1) fail('The saved correction history is incomplete.'); });
    doc.latest = doc.revisions[doc.revisions.length - 1];
  }
  return docs;
}

const dateOf = doc => doc.latest.data.date || doc.revisions[0].createdAt.slice(0, 10);
const byDate = (a, b) => dateOf(a).localeCompare(dateOf(b)) || a.revisions[0].createdAt.localeCompare(b.revisions[0].createdAt) || a.docId.localeCompare(b.docId);
const sumChecked = (...values) => {
  const total = values.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(total)) fail('Totals exceed the supported range.');
  return total;
};

export class View {
  constructor(entries) {
    this.entries = entries;
    this.docs = buildState(entries);
    this._alloc = null;
    this._stock = null;
  }
  with(newEntries) { return new View([...this.entries, ...newEntries]); }

  get(docId) { return this.docs.get(docId) || null; }
  history(docId) { return this.docs.get(docId)?.revisions || []; }
  active(doc) { return doc.latest.status === 'active'; }
  list(kind, { includeVoid = true } = {}) {
    return [...this.docs.values()].filter(doc => doc.kind === kind && (includeVoid || this.active(doc))).sort(byDate);
  }
  profile() { return this.docs.get('profile')?.latest.data || null; }
  parties() { return this.list('party').sort((a, b) => nameKey(a.latest.data.name).localeCompare(nameKey(b.latest.data.name)) || a.docId.localeCompare(b.docId)); }
  items() { return this.list('item').sort((a, b) => nameKey(a.latest.data.name).localeCompare(nameKey(b.latest.data.name)) || a.docId.localeCompare(b.docId)); }
  // Same display name under the same normalisation. Hindi and Latin spellings are different names on purpose.
  partiesNamed(name) { return this.parties().filter(doc => nameKey(doc.latest.data.name) === nameKey(name)); }
  itemsNamed(name) { return this.items().filter(doc => nameKey(doc.latest.data.name) === nameKey(name)); }
  hasOp(opId) { return this.entries.find(entry => entry.opId === opId) || null; }

  // -------- numbering: next number in the series, computed from the journal inside the confirm transaction
  // `offset` numbers the 2nd, 3rd… document of one kind inside a single batch. Throws a specific, recoverable error when
  // the series is full; nothing is ever issued or stored by this method.
  nextNumber(kind, offset = 0) {
    const prefix = kind === 'sale' ? (this.profile()?.invoicePrefix || SERIES.sale) : SERIES[kind];
    let max = 0n;
    const pattern = new RegExp(`^${prefix}-(\\d+)$`);
    for (const doc of this.docs.values()) {
      if (doc.kind !== kind) continue;
      const match = doc.revisions[0].data.number.match(pattern);
      if (match && BigInt(match[1]) > max) max = BigInt(match[1]);
    }
    const serial = max + 1n + BigInt(offset);
    if (serial > MAX_SERIAL) {
      fail(kind === 'sale'
        ? `The ${prefix} invoice series is full (it has reached ${prefix}-${MAX_SERIAL}). Choose a new invoice prefix in Settings, then save again. Nothing was saved and no number was used.`
        : `The ${prefix} series is full (it has reached ${prefix}-${MAX_SERIAL}), so no more ${kind} documents can be numbered in this book. Nothing was saved and no number was used. Export a backup and start a new book.`);
    }
    return `${prefix}-${String(serial).padStart(4, '0')}`;
  }

  // -------- allocations (receipts/payments → invoices/bills). Void on either side counts for nothing.
  allocationIndex() {
    if (this._alloc) return this._alloc;
    const index = new Map();
    for (const doc of this.docs.values()) {
      if (!['receipt', 'payment'].includes(doc.kind) || !this.active(doc)) continue;
      const target = doc.kind === 'receipt' ? 'sale' : 'purchase';
      for (const alloc of doc.latest.data.allocations) {
        const to = this.docs.get(alloc.docId);
        if (!to || to.kind !== target || !this.active(to) || to.latest.data.partyId !== doc.latest.data.partyId) continue;
        index.set(alloc.docId, sumChecked(index.get(alloc.docId) || 0, alloc.paise));
        index.set(`from:${doc.docId}`, sumChecked(index.get(`from:${doc.docId}`) || 0, alloc.paise));
      }
    }
    this._alloc = index;
    return index;
  }
  allocated(docId) { return this.allocationIndex().get(docId) || 0; }
  outstanding(docId) {
    const doc = this.docs.get(docId);
    if (!doc || !['sale', 'purchase'].includes(doc.kind) || !this.active(doc)) return 0;
    return doc.latest.data.totalPaise - this.allocated(docId);
  }
  unallocated(receiptDocId) {
    const doc = this.docs.get(receiptDocId);
    if (!doc || !this.active(doc)) return 0;
    return doc.latest.data.amountPaise - (this.allocationIndex().get(`from:${receiptDocId}`) || 0);
  }

  // -------- stock = Σ over active documents; never stored
  stockMap() {
    if (this._stock) return this._stock;
    const stock = new Map();
    const add = (id, qty) => stock.set(id, sumChecked(stock.get(id) || 0, qty));
    for (const doc of this.docs.values()) {
      if (!this.active(doc)) continue;
      const data = doc.latest.data;
      if (doc.kind === 'sale' || doc.kind === 'purchase') {
        for (const line of data.lines) if (line.itemId && line.tracked) add(line.itemId, doc.kind === 'sale' ? -line.qty3 : line.qty3);
      } else if (doc.kind === 'stockAdjust') add(data.itemId, data.deltaQty3);
    }
    this._stock = stock;
    return stock;
  }
  stock(itemId) { return this.stockMap().get(itemId) || 0; }
  movements(itemId) {
    const rows = [];
    for (const doc of this.docs.values()) {
      const data = doc.latest.data;
      if (doc.kind === 'stockAdjust' && data.itemId === itemId) rows.push({ docId: doc.docId, date: data.date, at: doc.revisions[0].createdAt, type: `adjust:${data.reason}`, number: '', qty3: data.deltaQty3, status: doc.latest.status });
      if ((doc.kind === 'sale' || doc.kind === 'purchase')) for (const line of data.lines) if (line.itemId === itemId && line.tracked) rows.push({ docId: doc.docId, date: data.date, at: doc.revisions[0].createdAt, type: doc.kind, number: data.number, qty3: doc.kind === 'sale' ? -line.qty3 : line.qty3, status: doc.latest.status });
    }
    return rows.sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at) || a.docId.localeCompare(b.docId));
  }

  // -------- positions. Customer and supplier sides are separate accounts and are never netted.
  position(partyId) {
    const side = (invoiceKind, moneyKind, role) => {
      let invoiced = 0; let moved = 0; let refunds = 0; let unallocated = 0;
      const open = [];
      for (const doc of this.docs.values()) {
        if (!this.active(doc) || doc.latest.data.partyId !== partyId) continue;
        const data = doc.latest.data;
        if (doc.kind === invoiceKind) {
          invoiced = sumChecked(invoiced, data.totalPaise);
          const left = this.outstanding(doc.docId);
          if (left > 0) open.push({ docId: doc.docId, number: data.number, date: data.date, outstandingPaise: left });
        } else if (doc.kind === moneyKind) { moved = sumChecked(moved, data.amountPaise); unallocated = sumChecked(unallocated, this.unallocated(doc.docId)); }
        else if (doc.kind === 'refund' && data.role === role) refunds = sumChecked(refunds, data.amountPaise);
      }
      // positive: they owe you (customer) / you owe them (supplier). negative: advance/credit held.
      const balancePaise = sumChecked(invoiced, -moved, refunds);
      return { role, invoicedPaise: invoiced, settledPaise: moved, refundedPaise: refunds, balancePaise, unallocatedPaise: unallocated, open: open.sort((a, b) => a.date.localeCompare(b.date)) };
    };
    return { customer: side('sale', 'receipt', 'customer'), supplier: side('purchase', 'payment', 'supplier') };
  }

  // Statement rows for one party and one role, oldest first, with a running balance in the same direction as position().
  ledger(partyId, role) {
    const invoiceKind = role === 'customer' ? 'sale' : 'purchase';
    const moneyKind = role === 'customer' ? 'receipt' : 'payment';
    const docs = [...this.docs.values()].filter(doc => [invoiceKind, moneyKind, 'refund'].includes(doc.kind) && doc.latest.data.partyId === partyId && (doc.kind !== 'refund' || doc.latest.data.role === role)).sort(byDate);
    let balance = 0;
    return docs.map(doc => {
      const data = doc.latest.data;
      const live = this.active(doc);
      const delta = !live ? 0 : doc.kind === invoiceKind ? data.totalPaise : doc.kind === moneyKind ? -data.amountPaise : data.amountPaise;
      balance = sumChecked(balance, delta);
      const label = doc.kind === invoiceKind ? (role === 'customer' ? 'Invoice' : 'Purchase bill') : doc.kind === moneyKind ? (role === 'customer' ? 'Receipt' : 'Payment') : 'Refund';
      return { docId: doc.docId, date: data.date, type: label, number: data.number, reference: data.reference || '', amountPaise: doc.kind === invoiceKind ? data.totalPaise : data.amountPaise, deltaPaise: delta, balancePaise: balance, status: doc.latest.status, revision: doc.latest.revision, note: data.note };
    });
  }

  summary({ from = '', to = '' } = {}) {
    const inRange = doc => (!from || doc.latest.data.date >= from) && (!to || doc.latest.data.date <= to);
    const totals = { sales: 0, purchases: 0, receipts: 0, payments: 0, salesCount: 0, purchasesCount: 0 };
    for (const doc of this.docs.values()) {
      if (!['sale', 'purchase', 'receipt', 'payment'].includes(doc.kind) || !this.active(doc) || !inRange(doc)) continue;
      const data = doc.latest.data;
      if (doc.kind === 'sale') { totals.sales = sumChecked(totals.sales, data.totalPaise); totals.salesCount += 1; }
      if (doc.kind === 'purchase') { totals.purchases = sumChecked(totals.purchases, data.totalPaise); totals.purchasesCount += 1; }
      if (doc.kind === 'receipt') totals.receipts = sumChecked(totals.receipts, data.amountPaise);
      if (doc.kind === 'payment') totals.payments = sumChecked(totals.payments, data.amountPaise);
    }
    const receivable = { owedPaise: 0, advancePaise: 0, accounts: 0 };
    const payable = { owedPaise: 0, advancePaise: 0, accounts: 0 };
    for (const party of this.parties()) {
      const position = this.position(party.docId);
      for (const [target, side] of [[receivable, position.customer], [payable, position.supplier]]) {
        if (!side.invoicedPaise && !side.settledPaise && !side.refundedPaise) continue;
        target.accounts += 1;
        if (side.balancePaise > 0) target.owedPaise = sumChecked(target.owedPaise, side.balancePaise);
        else target.advancePaise = sumChecked(target.advancePaise, -side.balancePaise);
      }
    }
    const lowStock = []; const negativeStock = [];
    for (const item of this.items()) {
      if (!item.latest.data.tracked) continue;
      const qty = this.stock(item.docId);
      (qty < 0 ? negativeStock : qty === 0 ? lowStock : []).push({ itemId: item.docId, name: item.latest.data.name, qty3: qty });
    }
    return { ...totals, receivable, payable, outOfStock: lowStock, negativeStock };
  }
}

// ---------------------------------------------------------------- invariants checked inside the confirm transaction
export function checkInvariants(before, after, newEntries) {
  const touched = new Set(newEntries.map(entry => entry.docId));
  // a document number identifies one document per series; a merged or imported journal may not reuse one
  const numbers = new Map();
  for (const doc of after.docs.values()) {
    if (typeof doc.latest.data.number !== 'string' || !doc.latest.data.number) continue;
    const key = `${doc.kind}:${doc.latest.data.number}`;
    if (numbers.has(key) && (touched.has(doc.docId) || touched.has(numbers.get(key)))) fail(`The number ${doc.latest.data.number} is already used by another ${doc.kind}. Nothing was changed.`);
    numbers.set(key, doc.docId);
  }
  const allowNegative = newEntries.some(entry => entry.data.allowNegativeStock === true);
  for (const entry of newEntries) {
    const data = entry.data;
    if (entry.status === 'void') continue;
    const party = data.partyId ? after.get(data.partyId) : null;
    if (['sale', 'purchase', 'receipt', 'payment', 'refund'].includes(entry.kind)) {
      if (!party || party.kind !== 'party') fail('Choose a saved party for this document.');
      const role = entry.kind === 'refund' ? data.role : ['sale', 'receipt'].includes(entry.kind) ? 'customer' : 'supplier';
      if (!party.latest.data.roles.includes(role)) fail(`${party.latest.data.name} is not set up as a ${role}. Add that role to the party first.`);
    }
    if (entry.kind === 'sale' || entry.kind === 'purchase') {
      for (const line of data.lines) {
        if (!line.itemId) continue;
        const item = after.get(line.itemId);
        if (!item || item.kind !== 'item') fail(`The item “${line.name}” is no longer in the catalog.`);
        if (item.latest.data.tracked !== line.tracked) fail(`Stock tracking for “${line.name}” changed. Re-select the item.`);
      }
    }
    if (entry.kind === 'stockAdjust') {
      const item = after.get(data.itemId);
      if (!item || item.kind !== 'item') fail('Choose a saved item for the stock adjustment.');
      if (!item.latest.data.tracked) fail('Only stock-tracked items can be adjusted.');
    }
  }
  // roles may not be dropped while active documents rely on them; tracking may not change once stock moved
  for (const entry of newEntries) {
    if (entry.kind === 'party' && entry.status === 'active') {
      for (const [role, kinds] of [['customer', ['sale', 'receipt']], ['supplier', ['purchase', 'payment']]]) {
        if (entry.data.roles.includes(role)) continue;
        const used = [...after.docs.values()].some(doc => kinds.includes(doc.kind) && after.active(doc) && doc.latest.data.partyId === entry.docId);
        if (used) fail(`${entry.data.name} still has ${role} documents. Void them before removing that role.`);
      }
    }
    if (entry.kind === 'item' && entry.revision > 1) {
      const previous = before.get(entry.docId)?.latest.data;
      if (previous && previous.tracked !== entry.data.tracked) fail('Stock tracking cannot be changed after an item is created. Create a new item instead.');
    }
  }
  for (const doc of after.docs.values()) {
    if (!after.active(doc)) continue;
    const data = doc.latest.data;
    if (doc.kind === 'sale' || doc.kind === 'purchase') {
      if (after.outstanding(doc.docId) < 0) fail(`${data.number} would be paid more than its total. Reduce the receipts or allocations first.`);
    }
    if (doc.kind === 'receipt' || doc.kind === 'payment') {
      const target = doc.kind === 'receipt' ? 'sale' : 'purchase';
      for (const alloc of data.allocations) {
        const to = after.get(alloc.docId);
        if (!to || to.kind !== target) fail('An allocation points at a document that does not exist.');
        if (after.active(to) && to.latest.data.partyId !== data.partyId) fail(touched.has(doc.docId) ? 'An allocation points at another party\'s document.' : 'A document cannot move to another party while receipts are allocated to it.');
      }
    }
  }
  // stock: every tracked item touched by this change must stay >= 0 unless the change carries the visible override
  const itemsTouched = new Set();
  for (const id of touched) {
    for (const view of [before, after]) {
      const doc = view.get(id);
      if (!doc) continue;
      for (const revision of [doc.latest]) {
        if (revision.data.lines) revision.data.lines.forEach(line => line.itemId && line.tracked && itemsTouched.add(line.itemId));
        if (revision.data.itemId) itemsTouched.add(revision.data.itemId);
      }
    }
  }
  for (const itemId of itemsTouched) {
    const quantity = after.stock(itemId);
    if (quantity < 0 && quantity < before.stock(itemId) && !allowNegative) {
      const name = after.get(itemId)?.latest.data.name || 'an item';
      fail(`Not enough stock of “${name}”: this would leave ${quantity / 1000}. Add stock first, or explicitly allow negative stock.`);
    }
  }
}
