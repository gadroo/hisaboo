// File import: parsed CSV → column mapping → validated plan → one atomic batch.
// Every row is turned into the SAME draft a person would type and planned by planDraft, so an import
// can never bypass a validation. Nothing is written until the person confirms the previewed batch.
import { csvRows, nameKey, validISODate } from '../money.js';
import { canonical, sha256Bytes, sha256Text } from './sha256.js';
import { decodeText, parseCsv, LIMITS } from './csv.js';
import { newBizDraft, planDraft } from './plan.js';

export const TARGETS = {
  parties: { label: 'Customers and suppliers', fields: { name: 'Name', role: 'Role (customer / supplier / both)', phone: 'Phone', address: 'Address', taxId: 'Tax ID (as typed)', note: 'Note' }, required: ['name'] },
  items: { label: 'Items (catalog)', fields: { name: 'Name', unit: 'Unit', salePrice: 'Sale price', purchasePrice: 'Purchase price', tax: 'Tax rate %', hsn: 'HSN/SAC', tracked: 'Track stock (yes/no)', openingQty: 'Opening stock', note: 'Note' }, required: ['name'] },
  ledger: { label: 'Past sales, purchases, receipts and payments (amount-only)', fields: { date: 'Date', party: 'Party name', type: 'Type (sale / purchase / receipt / payment)', amount: 'Amount', reference: 'Reference / number', note: 'Note' }, required: ['date', 'party', 'type', 'amount'] },
};
const SYNONYMS = {
  name: ['name', 'party', 'party name', 'item', 'item name', 'product', 'customer', 'supplier', 'नाम'],
  role: ['role', 'type', 'kind', 'party type'],
  phone: ['phone', 'mobile', 'contact', 'phone number', 'mobile number', 'फोन'],
  address: ['address', 'पता'],
  taxId: ['tax id', 'gstin', 'tax number', 'tax no', 'pan'],
  note: ['note', 'notes', 'remark', 'remarks', 'description', 'narration'],
  unit: ['unit', 'uom', 'units'],
  salePrice: ['sale price', 'selling price', 'price', 'rate', 'mrp', 'sale rate'],
  purchasePrice: ['purchase price', 'buying price', 'cost', 'cost price', 'purchase rate'],
  tax: ['tax', 'tax rate', 'tax rate %', 'gst', 'gst %', 'tax %'],
  hsn: ['hsn', 'hsn code', 'hsn/sac', 'sac'],
  tracked: ['track stock', 'tracked', 'stock tracked', 'maintain stock'],
  openingQty: ['opening stock', 'opening qty', 'opening quantity', 'stock', 'quantity', 'qty'],
  date: ['date', 'txn date', 'transaction date', 'तारीख'],
  party: ['party', 'party name', 'name', 'customer', 'supplier', 'account'],
  type: ['type', 'txn type', 'transaction type', 'kind', 'entry type'],
  amount: ['amount', 'total', 'value', 'amt', 'रकम'],
  reference: ['reference', 'ref', 'number', 'invoice no', 'bill no', 'voucher', 'reference no'],
};
const norm = value => String(value ?? '').toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();

export function suggestMapping(target, headers) {
  const used = new Set();
  const mapping = {};
  for (const field of Object.keys(TARGETS[target].fields)) {
    const index = headers.findIndex((header, position) => !used.has(position) && (SYNONYMS[field] || []).includes(norm(header)));
    mapping[field] = index;
    if (index >= 0) used.add(index);
  }
  return mapping;
}

export function readFile(bytes, name = '') {
  if (bytes.length > LIMITS.maxBytes) throw new Error('This file is larger than the 2 MB import limit.');
  const { text, warning } = decodeText(bytes);
  const parsed = parseCsv(text);
  return { ...parsed, warning, fileHash: sha256Bytes(bytes), name: String(name).slice(0, 120), rowCount: parsed.rows.length };
}

// ---- cell cleaning. Ambiguity is an error, never a guess.
const cleanAmount = text => String(text ?? '').trim().replace(/^(?:₹|rs\.?|inr)\s*/i, '').replace(/,(?=\d{3}(?!\d))/g, '').replace(/\s+/g, '');
export function parseDateCell(text, format) {
  const value = String(text ?? '').trim();
  let match;
  if (format === 'iso') return validISODate(value) ? value : null;
  if ((match = value.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) {
    const [a, b, year] = [Number(match[1]), Number(match[2]), match[3]];
    const [day, month] = format === 'dmy' ? [a, b] : [b, a];
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return validISODate(iso) ? iso : null;
  }
  return null;
}
const TYPES = { sale: 'sale', invoice: 'sale', sales: 'sale', purchase: 'purchase', bill: 'purchase', purchases: 'purchase', receipt: 'receipt', received: 'receipt', payment: 'payment', paid: 'payment' };
const yesNo = value => { const text = norm(value); if (['yes', 'y', 'true', '1'].includes(text)) return true; if (['no', 'n', 'false', '0', ''].includes(text)) return false; return null; };
const ROLES = { customer: ['customer'], supplier: ['supplier'], both: ['customer', 'supplier'], 'customer+supplier': ['customer', 'supplier'], 'supplier+customer': ['customer', 'supplier'], 'customer supplier': ['customer', 'supplier'] };

export function buildImportPlan({ target, file, mapping, view, dateFormat = 'iso', createMissingParties = false, skipInvalid = false }) {
  const spec = TARGETS[target];
  if (!spec) throw new Error('Choose what you are importing.');
  for (const field of spec.required) if (!(mapping[field] >= 0)) throw new Error(`Map a column for “${spec.fields[field]}”.`);
  const used = Object.values(mapping).filter(index => index >= 0);
  if (new Set(used).size !== used.length) throw new Error('Each column can be used for only one field.');
  const batchId = `imp:${file.fileHash.slice(0, 16)}:${target}:${sha256Text(canonical({ mapping, dateFormat, createMissingParties })).slice(0, 8)}`;
  const cell = (row, field) => (mapping[field] >= 0 ? String(row[mapping[field]] ?? '').trim() : '');
  const rows = []; const entries = []; const batchWarnings = [];
  const seen = new Map();
  const existingParty = name => view.partiesNamed(name);
  const flagFormula = (row, fields) => fields.some(field => /^[=+\-@]/.test(cell(row, field)) && !/^[+-]?\d[\d\s-]*$/.test(cell(row, field)));
  let virtualParties = new Map();
  let workingView = view;

  if (target === 'ledger' && createMissingParties) {
    // First pass: which parties are missing and in which role? One extra party entry per distinct name+roles.
    const need = new Map();
    for (const row of file.rows) {
      const name = cell(row, 'party'); const type = TYPES[norm(cell(row, 'type'))];
      if (!name || !type || existingParty(name).length) continue;
      const role = type === 'sale' || type === 'receipt' ? 'customer' : 'supplier';
      if (!need.has(nameKey(name))) need.set(nameKey(name), { name, roles: new Set() });
      need.get(nameKey(name)).roles.add(role);
    }
    const created = [];
    for (const [key, info] of need) {
      const id = `${batchId}:p:${sha256Text(key).slice(0, 10)}`;
      const draft = newBizDraft('party', { id, name: info.name, customer: info.roles.has('customer'), supplier: info.roles.has('supplier'), source: 'import', origin: `${batchId}:party` });
      const plan = planDraft(draft, view);
      if (plan.valid) { created.push({ opId: id, docId: id, kind: 'party', status: 'active', data: plan.entries[0].data, suffix: '' }); virtualParties.set(key, id); }
    }
    if (created.length) {
      entries.push(...created);
      workingView = view.with(created.map(item => ({ v: 1, opId: item.opId, docId: item.docId, kind: 'party', revision: 1, previousRevision: 0, createdAt: new Date().toISOString(), status: 'active', data: item.data })));
      batchWarnings.push(`${created.length} missing ${created.length === 1 ? 'party' : 'parties'} will be created from the names in the file.`);
    }
  }

  file.rows.forEach((row, index) => {
    const line = index + 2; // 1-based with the header on line 1
    const info = { line, status: 'ok', messages: [], summary: '' };
    const fail = message => { info.status = 'error'; info.messages.push(message); };
    const skipBlank = row.every(value => String(value).trim() === '');
    if (skipBlank) return;
    if (flagFormula(row, Object.keys(spec.fields).filter(field => !['amount', 'salePrice', 'purchasePrice', 'openingQty', 'tax'].includes(field)))) info.messages.push('A cell starts with = + - or @; it is kept as plain text and is neutralised in exports.');
    const opId = `${batchId}:${index}`;
    let draft;
    if (target === 'parties') {
      const roleText = norm(cell(row, 'role'));
      let roles = ['customer'];
      if (cell(row, 'role')) { roles = ROLES[roleText]; if (!roles) { fail(`Role “${cell(row, 'role')}” is not customer, supplier or both.`); roles = ['customer']; } }
      draft = newBizDraft('party', { id: opId, name: cell(row, 'name'), customer: roles.includes('customer'), supplier: roles.includes('supplier'), phone: cell(row, 'phone'), address: cell(row, 'address'), taxId: cell(row, 'taxId'), note: cell(row, 'note'), source: 'import', origin: batchId });
    } else if (target === 'items') {
      const tracked = mapping.tracked >= 0 ? yesNo(cell(row, 'tracked')) : String(cell(row, 'openingQty')).trim() !== '';
      if (tracked === null) fail('“Track stock” must be yes or no.');
      draft = newBizDraft('item', { id: opId, name: cell(row, 'name'), unit: cell(row, 'unit') || 'pcs', salePrice: cleanAmount(cell(row, 'salePrice')), purchasePrice: cleanAmount(cell(row, 'purchasePrice')), tax: cell(row, 'tax').replace(/%$/, ''), hsn: cell(row, 'hsn'), tracked: Boolean(tracked), openingQty: cleanAmount(cell(row, 'openingQty')), note: cell(row, 'note'), source: 'import', origin: batchId });
    } else {
      const type = TYPES[norm(cell(row, 'type'))];
      if (!type) fail(`Type “${cell(row, 'type')}” is not sale, purchase, receipt or payment.`);
      const date = parseDateCell(cell(row, 'date'), dateFormat);
      if (!date) fail(`Date “${cell(row, 'date')}” does not match the selected format (${dateFormat === 'iso' ? 'YYYY-MM-DD' : dateFormat === 'dmy' ? 'DD/MM/YYYY' : 'MM/DD/YYYY'}).`);
      const name = cell(row, 'party');
      let partyId = '';
      const matches = existingParty(name);
      if (matches.length === 1) partyId = matches[0].docId;
      else if (matches.length > 1) fail(`“${name}” matches ${matches.length} saved parties. Rename one so the import is not ambiguous.`);
      else if (virtualParties.has(nameKey(name))) partyId = virtualParties.get(nameKey(name));
      else fail(`Party “${name}” is not saved yet. Import parties first or tick “create missing parties”.`);
      const common = { id: opId, partyId, date: date || '', source: 'import', origin: `${batchId}`, note: cell(row, 'note') };
      if (type === 'sale' || type === 'purchase') draft = newBizDraft(type, { ...common, lines: [], amount: cleanAmount(cell(row, 'amount')), paidNow: '0', reference: cell(row, 'reference') });
      else if (type === 'receipt' || type === 'payment') draft = newBizDraft(type, { ...common, amount: cleanAmount(cell(row, 'amount')), allocMode: 'none', mode: cell(row, 'reference') });
      else draft = newBizDraft('sale', common);
    }
    const savedByName = target !== 'ledger' && info.status !== 'error' && nameKey(draft.name) && (target === 'parties' ? view.partiesNamed(draft.name) : view.itemsNamed(draft.name)).length > 0;
    if (savedByName) { info.status = 'duplicate'; info.messages.push('Already in your book; skipped.'); }
    if (info.status !== 'error' && !savedByName) {
      const plan = planDraft(draft, workingView);
      if (!plan.valid) fail(Object.values(plan.errors).join(' '));
      else {
        // Duplicates. A name identifies a party or item. A ledger row is identified by its REFERENCE: rows that share one
        // are the same transaction. Rows with no reference cannot be told apart from genuinely repeated transactions
        // (two cash sales, same day, same amount), so they are kept and the preview says so. Retrying the same file is
        // caught by the stable per-row operation id, not by guessing from amounts.
        const first = plan.entries[0].data;
        const kind = plan.entries[0].kind;
        const reference = target === 'ledger' ? String(first.reference ?? first.mode ?? '').trim() : '';
        const amount = first.totalPaise ?? first.amountPaise;
        const key = target === 'ledger' ? canonical([first.date, first.partyId, kind, amount, reference]) : `${target}:${nameKey(first.name)}`;
        const similarSaved = target === 'ledger'
          ? [...view.docs.values()].some(doc => doc.kind === kind && canonical([doc.latest.data.date, doc.latest.data.partyId, doc.kind, doc.latest.data.totalPaise ?? doc.latest.data.amountPaise, String(doc.latest.data.reference ?? doc.latest.data.mode ?? '').trim()]) === key)
          : (target === 'parties' ? view.partiesNamed(first.name).length : view.itemsNamed(first.name).length) > 0;
        const unreferenced = target === 'ledger' && !reference;
        if (view.hasOp(opId)) { info.status = 'duplicate'; info.messages.push('Already imported from this file; skipped.'); }
        else if (similarSaved && !unreferenced) { info.status = 'duplicate'; info.messages.push(reference ? `Reference “${reference}” is already in your book (same date, party, type and amount); skipped.` : 'Already in your book; skipped.'); }
        else if (seen.has(key) && !unreferenced) { info.status = 'duplicate'; info.messages.push(target === 'ledger' ? `Same reference “${reference}” as line ${seen.get(key)} in this file (same date, party, type and amount); treated as a duplicate and skipped.` : `Same as line ${seen.get(key)} in this file; skipped.`); }
        else {
          if (unreferenced && similarSaved) info.messages.push('Looks like an entry already in your book (same date, party, type and amount) but there is no reference to tell them apart, so it will be imported as a separate entry.');
          if (unreferenced && seen.has(key)) info.messages.push(`Same date, party, type and amount as line ${seen.get(key)}, but there is no reference to tell them apart; kept as a separate transaction.`);
          if (!seen.has(key)) seen.set(key, line);
          plan.entries.forEach(item => entries.push({ ...item, opId: item.suffix ? `${opId}:${item.suffix}` : opId, docId: item.docId }));
          info.summary = target === 'ledger' ? `${kind} · ${first.partyName} · ${amount / 100}` : first.name;
        }
      }
    }
    rows.push(info);
  });
  const counts = { ok: rows.filter(item => item.status === 'ok').length, error: rows.filter(item => item.status === 'error').length, duplicate: rows.filter(item => item.status === 'duplicate').length };
  // created parties are only useful if a row that needs them survived
  const referenced = new Set(entries.filter(item => item.kind !== 'party').map(item => item.data.partyId));
  const pruned = entries.filter(item => !(item.kind === 'party' && [...virtualParties.values()].includes(item.docId) && !referenced.has(item.docId)));
  // `replan` lets the book re-run this exact import (same file, mapping and options) against the journal inside the confirm
  // transaction, so a preview can never be applied over a state it did not see.
  const replan = freshView => buildImportPlan({ target, file, mapping, view: freshView, dateFormat, createMissingParties, skipInvalid }).batch;
  const batch = { id: batchId, entries: pruned, warnings: batchWarnings, target, replan };
  const blocked = counts.error > 0 && !skipInvalid;
  const empty = counts.ok === 0;
  return { batch, rows, counts, canConfirm: !blocked && !empty, reason: empty ? (counts.duplicate ? 'Every row is already in your book, so nothing would change.' : 'There are no valid rows to import.') : blocked ? `${counts.error} rows have problems. Fix the file, or choose to skip them explicitly.` : '', skippedInvalid: skipInvalid ? counts.error : 0 };
}

export function errorReportCsv(plan) {
  return csvRows([['line', 'status', 'message'], ...plan.rows.filter(item => item.status !== 'ok').map(item => [item.line, item.status, item.messages.join(' ')])]);
}
