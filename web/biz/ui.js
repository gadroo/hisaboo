// Shared building blocks for the business screens: field editors for every draft kind, and the review panel.
// Everything is built with h() (text nodes only). Nothing here saves; the screen calls BusinessBook.confirm with the digest
// that this review panel displayed.
import { h } from '../dom.js';
import { formatMoney, formatQty3, formatBp } from '../money.js';
import { emptyLine } from './plan.js';
import { directionLabel } from './statements.js';

export const money = formatMoney;
let uid = 0;
export const nextId = () => `f${(uid += 1)}`;

export function select(options, value, onChange, props = {}) {
  const node = h('select', { ...props }, options.map(([val, label]) => h('option', { value: val, text: label })));
  node.value = value ?? '';
  if (onChange) node.addEventListener('change', () => onChange(node.value));
  return node;
}

// field → { node, set } with an error slot addressed by data-error="<path>"
export function field(label, control, { path = '', hint = '', wide = false } = {}) {
  const id = control.id || nextId();
  control.id = id;
  return h('div', { class: `field${wide ? ' wide' : ''}` }, h('label', { for: id, text: label }), hint && h('small', { text: hint }), control, h('span', { class: 'field-error', 'data-error': path, role: 'alert' }));
}
export const textInput = (value, onInput, props = {}) => { const n = h('input', { type: 'text', autocomplete: 'off', ...props }); n.value = value ?? ''; n.addEventListener('input', () => onInput(n.value)); return n; };
export const areaInput = (value, onInput, props = {}) => { const n = h('textarea', { rows: 2, ...props }); n.value = value ?? ''; n.addEventListener('input', () => onInput(n.value)); return n; };
export const dateInput = (value, onInput) => { const n = h('input', { type: 'date' }); n.value = value ?? ''; n.addEventListener('input', () => onInput(n.value)); return n; };
export const checkbox = (label, checked, onChange, path = '') => { const n = h('input', { type: 'checkbox' }); n.checked = Boolean(checked); n.addEventListener('change', () => onChange(n.checked)); n.id = nextId(); return h('div', { class: 'check wide' }, n, h('label', { for: n.id, text: label }), h('span', { class: 'field-error', 'data-error': path, role: 'alert' })); };

const partyOptions = (view, role) => [['', `Choose ${role}…`], ...view.parties().filter(p => p.latest.data.roles.includes(role)).map(p => [p.docId, partyLabel(view, p)])];
// Same-name parties are listed with their phone/address so they cannot be confused.
export const partyLabel = (view, doc) => {
  const d = doc.latest.data;
  const same = view.partiesNamed(d.name).length > 1;
  return `${d.name}${same ? ` (${[d.phone, d.address].filter(Boolean).join(', ') || `#${doc.docId.slice(0, 6)}`})` : ''} · ${d.roles.join('/')}`;
};
const itemOptions = view => [['', 'Type a name or pick an item…'], ...view.items().map(i => [i.docId, `${i.latest.data.name} (${i.latest.data.unit})`])];
const REASONS = [['opening', 'Opening stock'], ['count', 'Stock count correction'], ['damage', 'Damaged / lost'], ['correction', 'Correction'], ['other', 'Other']];

function lineEditor(draft, view, changed, rerender) {
  const wrap = h('div', { class: 'lines', 'data-testid': 'lines' });
  const kind = draft.kind;
  draft.lines.forEach((line, index) => {
    const set = key => value => { line[key] = value; delete line.rateFromCatalog; changed(); };
    const pick = select(itemOptions(view), line.itemId, value => {
      line.itemId = value;
      const item = value ? view.get(value) : null;
      if (item) { const d = item.latest.data; line.name = d.name; line.unit = d.unit; line.hsn = d.hsn || ''; const price = kind === 'sale' ? d.salePaise : d.purchasePaise; if (price != null) { line.rate = `${Math.floor(price / 100)}.${String(price % 100).padStart(2, '0')}`; line.rateFromCatalog = true; } if (d.taxBp != null) line.tax = String(d.taxBp / 100); }
      rerender(); changed();
    }, { 'aria-label': `Line ${index + 1} catalog item` });
    const stock = line.itemId && view.get(line.itemId)?.latest.data.tracked ? `On hand: ${formatQty3(view.stock(line.itemId))} ${view.get(line.itemId).latest.data.unit}` : line.itemId ? 'Service / stock not tracked' : '';
    wrap.append(h('fieldset', { class: 'line' },
      h('legend', { text: `Line ${index + 1}` }),
      field('Item', pick, { path: `lines.${index}.itemId`, hint: stock }),
      field('Name on document', textInput(line.name, set('name'), { maxlength: 120 }), { path: `lines.${index}.name` }),
      field('Qty', textInput(line.qty, set('qty'), { inputmode: 'decimal', placeholder: 'e.g. 2.5' }), { path: `lines.${index}.qty` }),
      field('Unit', textInput(line.unit, set('unit'), { maxlength: 16 }), { path: `lines.${index}.unit` }),
      field(kind === 'sale' ? 'Price per unit ₹' : 'Cost per unit ₹', textInput(line.rate, set('rate'), { inputmode: 'decimal', placeholder: 'required; 0 only if free' }), { path: `lines.${index}.rate`, hint: line.rateFromCatalog ? 'Pre-filled from your saved catalog price: check it.' : '' }),
      field('Discount', textInput(line.discount, set('discount'), { placeholder: '10% or ₹ amount' }), { path: `lines.${index}.discount` }),
      field('Tax % (you type it)', textInput(line.tax, set('tax'), { inputmode: 'decimal', placeholder: 'blank = none' }), { path: `lines.${index}.tax` }),
      field('HSN/SAC (as typed)', textInput(line.hsn, set('hsn'), { maxlength: 10 }), { path: `lines.${index}.hsn` }),
      h('button', { type: 'button', class: 'button quiet', onclick: () => { draft.lines.splice(index, 1); rerender(); changed(); }, text: 'Remove line' })));
  });
  wrap.append(h('button', { type: 'button', class: 'button outline', 'data-testid': 'add-line', onclick: () => { draft.lines.push(emptyLine()); rerender(); changed(); }, text: 'Add item line' }));
  return wrap;
}

export function editorFor(draft, view, changed) {
  const root = h('div', { class: 'form-grid', 'data-testid': `editor-${draft.kind}` });
  const set = key => value => { draft[key] = value; changed(); };
  const add = (...nodes) => root.append(...nodes.filter(Boolean));
  const rerender = () => { const next = editorFor(draft, view, changed); root.replaceWith(next); };
  const k = draft.kind;
  add(h('div', { class: 'wide' }, draft.targetId && h('p', { class: 'edit-context', text: `Correcting an existing record (revision ${draft.baseRevision}). The earlier version stays in its history.` })));
  if (k === 'party') {
    add(field('Name', textInput(draft.name, set('name'), { maxlength: 120 }), { path: 'name' }),
      checkbox('Customer (they buy from you)', draft.customer, set('customer'), 'roles'), checkbox('Supplier (you buy from them)', draft.supplier, set('supplier')),
      field('Phone (optional, typed by you)', textInput(draft.phone, set('phone'), { maxlength: 30 }), { path: 'phone' }),
      field('Address (optional)', areaInput(draft.address, set('address')), { path: 'address', wide: true }),
      field('Tax ID (optional, not verified)', textInput(draft.taxId, set('taxId'), { maxlength: 40 }), { path: 'taxId' }),
      field('Note', areaInput(draft.note, set('note')), { path: 'note', wide: true }),
      checkbox('Yes, a different party with the same name', draft.allowDuplicateName, set('allowDuplicateName'), 'name'));
  } else if (k === 'item') {
    add(field('Item name', textInput(draft.name, set('name'), { maxlength: 120 }), { path: 'name' }), field('Unit', textInput(draft.unit, set('unit'), { maxlength: 16 }), { path: 'unit' }),
      field('Sale price ₹ (optional)', textInput(draft.salePrice, set('salePrice'), { inputmode: 'decimal' }), { path: 'salePrice' }), field('Purchase price ₹ (optional)', textInput(draft.purchasePrice, set('purchasePrice'), { inputmode: 'decimal' }), { path: 'purchasePrice' }),
      field('Tax % (optional, you type it)', textInput(draft.tax, set('tax'), { inputmode: 'decimal' }), { path: 'tax' }), field('HSN/SAC (optional, as typed)', textInput(draft.hsn, set('hsn'), { maxlength: 10 }), { path: 'hsn' }),
      draft.targetId ? h('p', { class: 'hint wide', text: draft.tracked ? 'Stock-tracked. This cannot be changed later.' : 'Service / not stock-tracked. This cannot be changed later.' }) : checkbox('Track stock for this item (leave off for services)', draft.tracked, v => { draft.tracked = v; changed(); rerender(); }, 'tracked'),
      !draft.targetId && draft.tracked && field('Opening stock', textInput(draft.openingQty, set('openingQty'), { inputmode: 'decimal', placeholder: 'blank = none yet; 0 allowed' }), { path: 'openingQty', hint: 'Recorded as an auditable stock adjustment.' }),
      field('Note', areaInput(draft.note, set('note')), { path: 'note', wide: true }),
      checkbox('Yes, a different item with the same name', draft.allowDuplicateName, set('allowDuplicateName'), 'name'));
  } else if (k === 'profile') {
    add(field('Business name', textInput(draft.name, set('name'), { maxlength: 80 }), { path: 'name' }), field('Invoice prefix', textInput(draft.invoicePrefix, set('invoicePrefix'), { maxlength: 8 }), { path: 'invoicePrefix', hint: 'Letters/digits, e.g. INV' }),
      field('Phone', textInput(draft.phone, set('phone'), { maxlength: 30 }), { path: 'phone' }), field('Tax ID (printed as typed, not verified)', textInput(draft.taxId, set('taxId'), { maxlength: 40 }), { path: 'taxId' }),
      field('Address', areaInput(draft.address, set('address')), { path: 'address', wide: true }), field('Note', areaInput(draft.note, set('note')), { path: 'note', wide: true }));
  } else if (k === 'stockAdjust') {
    add(field('Item', select(view.items().filter(i => i.latest.data.tracked).map(i => [i.docId, `${i.latest.data.name} (now ${formatQty3(view.stock(i.docId))} ${i.latest.data.unit})`]), draft.itemId, v => set('itemId')(v)), { path: 'itemId' }),
      field('Change in quantity (+ adds, − removes)', textInput(draft.qty, set('qty'), { inputmode: 'decimal', placeholder: 'e.g. 5 or -2.5' }), { path: 'qty' }),
      field('Reason', select(REASONS, draft.reason, set('reason')), { path: 'reason' }), field('Date', dateInput(draft.date, set('date')), { path: 'date' }),
      field('Note', areaInput(draft.note, set('note')), { path: 'note', wide: true }), checkbox('Allow stock to go below zero (shown on review)', draft.allowNegativeStock, set('allowNegativeStock')));
    if (!draft.itemId && view.items().some(i => i.latest.data.tracked)) draft.itemId = view.items().find(i => i.latest.data.tracked).docId;
  } else if (k === 'void') {
    add(field('Why is this being voided?', textInput(draft.reason, set('reason'), { maxlength: 200 }), { path: 'reason', wide: true, hint: 'Kept in the history. A void never refunds money.' }), checkbox('Allow stock to go below zero if needed', draft.allowNegativeStock, set('allowNegativeStock')));
  } else if (k === 'refund') {
    add(field('Whose money is returned?', select([['customer', 'Refund paid to a customer'], ['supplier', 'Refund received from a supplier']], draft.role, v => { draft.role = v; changed(); rerender(); }), { path: 'role' }),
      field('Party', select(partyOptions(view, draft.role), draft.partyId, set('partyId')), { path: 'partyId' }), field('Amount ₹', textInput(draft.amount, set('amount'), { inputmode: 'decimal' }), { path: 'amount' }),
      field('Date', dateInput(draft.date, set('date')), { path: 'date' }), field('Note', areaInput(draft.note, set('note')), { path: 'note', wide: true }));
  } else if (k === 'sale' || k === 'purchase') {
    const role = k === 'sale' ? 'customer' : 'supplier';
    add(field(k === 'sale' ? 'Customer' : 'Supplier', select(partyOptions(view, role), draft.partyId, v => { draft.partyId = v; changed(); }), { path: 'partyId' }), field('Date', dateInput(draft.date, set('date')), { path: 'date' }),
      field(k === 'sale' ? 'Your invoice reference (optional)' : 'Supplier’s bill number (optional)', textInput(draft.reference, set('reference'), { maxlength: 40 }), { path: 'reference' }),
      h('div', { class: 'wide' }, lineEditor(draft, view, changed, rerender), h('span', { class: 'field-error', 'data-error': 'lines', role: 'alert' })));
    if (!draft.lines.length) add(field('…or an amount-only total ₹ (no items, no stock change)', textInput(draft.amount, set('amount'), { inputmode: 'decimal' }), { path: 'amount', wide: true }));
    if (!draft.targetId) add(field(k === 'sale' ? 'Received now ₹ (0 if nothing)' : 'Paid now ₹ (0 if nothing)', textInput(draft.paidNow, set('paidNow'), { inputmode: 'decimal', placeholder: 'required: never guessed' }), { path: 'paidNow' }), field('Payment mode (optional)', textInput(draft.payMode, set('payMode'), { maxlength: 40, placeholder: 'cash, UPI…' }), { path: 'payMode' }));
    add(field('Note', areaInput(draft.note, set('note')), { path: 'note', wide: true }), checkbox('Allow stock to go below zero (shown on review)', draft.allowNegativeStock, set('allowNegativeStock')));
  } else if (k === 'receipt' || k === 'payment') {
    const role = k === 'receipt' ? 'customer' : 'supplier';
    const invoiceKind = k === 'receipt' ? 'sale' : 'purchase';
    const open = () => (draft.partyId ? view.list(invoiceKind, { includeVoid: false }).filter(doc => doc.latest.data.partyId === draft.partyId && view.outstanding(doc.docId) > 0) : []);
    add(field(role === 'customer' ? 'Customer' : 'Supplier', select(partyOptions(view, role), draft.partyId, v => { draft.partyId = v; changed(); rerender(); }), { path: 'partyId' }),
      field(k === 'receipt' ? 'Amount received ₹' : 'Amount paid ₹', textInput(draft.amount, set('amount'), { inputmode: 'decimal' }), { path: 'amount' }), field('Date', dateInput(draft.date, set('date')), { path: 'date' }),
      field('Apply to', select([['oldest', 'Oldest open documents first'], ['manual', 'Choose documents myself'], ['none', 'Do not apply (keep as advance / credit)']], draft.allocMode, v => { draft.allocMode = v; changed(); rerender(); }), { path: 'allocMode' }),
      field('Mode (optional)', textInput(draft.mode, set('mode'), { maxlength: 40, placeholder: 'cash, UPI…' }), { path: 'mode' }));
    if (draft.allocMode === 'manual') {
      const box = h('div', { class: 'wide allocs' }, h('p', { class: 'hint', text: open().length ? 'Amount to apply to each open document:' : 'This party has no open documents.' }));
      for (const doc of open()) {
        let slot = draft.allocations.find(a => a.docId === doc.docId);
        if (!slot) { slot = { docId: doc.docId, amount: '' }; draft.allocations.push(slot); }
        const index = draft.allocations.indexOf(slot);
        box.append(field(`${doc.latest.data.number} · ${doc.latest.data.date} · outstanding ${money(view.outstanding(doc.docId))}`, textInput(slot.amount, v => { slot.amount = v; changed(); }, { inputmode: 'decimal' }), { path: `allocations.${index}` }));
      }
      add(box, h('span', { class: 'field-error', 'data-error': 'allocations', role: 'alert' }));
    }
    add(field('Note', areaInput(draft.note, set('note')), { path: 'note', wide: true }));
  }
  add(h('span', { class: 'field-error wide', 'data-error': '_', role: 'alert' }));
  return root;
}

export function showErrors(scope, errors) {
  scope.querySelectorAll('[data-error]').forEach(node => { node.textContent = ''; });
  let first = null;
  for (const [path, message] of Object.entries(errors || {})) {
    const node = scope.querySelector(`[data-error="${CSS.escape(path)}"]`) || scope.querySelector('[data-error="_"]');
    if (node) { node.textContent = message; first ||= node; }
  }
  first?.scrollIntoView({ block: 'center' });
}

// The review panel: exactly what a confirm will write (digest-bound).
export function reviewPanel(pv, { onConfirm, onCancel, busy = false }) {
  const s = pv.summary || {};
  const rows = [];
  const row = (label, value) => rows.push(h('div', { class: 'review-row' }, h('span', { text: label }), h('strong', { text: value })));
  const kind = s.kind;
  if (kind === 'sale' || kind === 'purchase') {
    row(kind === 'sale' ? 'Sale to' : 'Purchase from', s.partyName); row('Date', s.date); if (s.reference) row('Reference', s.reference);
    row('Document numbers', (pv.nextNumbers || []).map(n => `${n.number}`).join(', ') || 'kept');
    if (s.amountOnly) row('Amount-only total (no stock effect)', money(s.totalPaise));
    else (s.lines || []).forEach((line, i) => row(`${i + 1}. ${line.name}`, `${formatQty3(line.qty3)} ${line.unit} × ${money(line.ratePaise)}${line.discountPaise ? ` − ${money(line.discountPaise)}` : ''}${line.taxBp != null ? ` + tax ${formatBp(line.taxBp)} ${money(line.taxPaise)}` : ''} = ${money(line.totalPaise)}`));
    row('Total', money(s.totalPaise));
    if (!s.editing) { row(kind === 'sale' ? 'Received now' : 'Paid now', money(s.paidNowPaise)); row(kind === 'sale' ? 'Balance due from customer' : 'Balance you owe supplier', money(s.balanceDuePaise)); }
  } else if (kind === 'receipt' || kind === 'payment') {
    row(kind === 'receipt' ? 'Received from' : 'Paid to', s.partyName); row('Amount', money(s.amountPaise)); row('Date', s.date);
    (s.allocations || []).forEach(a => row('Applied to', `${money(a.paise)}`)); row(kind === 'receipt' ? 'Kept as customer advance / credit' : 'Kept as advance paid to supplier', money(s.unallocatedPaise));
  } else if (kind === 'void') { row('Voiding', `${s.targetKind} ${s.number}`); row('Reason', s.reason || ''); if (s.paidPaise) row('Money already applied (stays as credit, NOT refunded)', money(s.paidPaise)); }
  else if (kind === 'refund') { row('Refund', `${money(s.amountPaise)} ${s.role}`); }
  else row('Save', `${{ party: 'Party', item: 'Item', profile: 'Business profile', stockAdjust: 'Stock adjustment' }[kind] || kind}: ${s.name || s.itemName || ''}`.trim());
  const effects = [];
  for (const st of pv.effects?.stock || []) effects.push(h('li', { text: `Stock · ${st.name}: ${formatQty3(st.beforeQty3)} → ${formatQty3(st.afterQty3)} ${st.unit}` }));
  for (const p of pv.effects?.parties || []) {
    for (const role of ['customer', 'supplier']) {
      const a = p.after?.[role]; const b = p.before?.[role];
      if (!a || (a.invoicedPaise === 0 && a.settledPaise === 0 && a.refundedPaise === 0 && (!b || b.balancePaise === a.balancePaise))) continue;
      if (b && b.balancePaise === a.balancePaise) continue;
      effects.push(h('li', { text: `${p.name} (${role}): ${b ? `${money(Math.abs(b.balancePaise))} ${directionLabel(role, b.balancePaise)}` : 'new'} → ${money(Math.abs(a.balancePaise))} ${directionLabel(role, a.balancePaise)}` }));
    }
  }
  return h('section', { class: 'review-panel', 'data-testid': 'review-panel', 'aria-live': 'polite' },
    h('h3', { text: 'Check before saving' }), h('div', { class: 'review-rows' }, rows),
    effects.length > 0 && h('div', {}, h('h4', { text: 'What changes' }), h('ul', {}, effects)),
    (pv.warnings || []).length > 0 && h('ul', { class: 'warnings' }, pv.warnings.map(w => h('li', { text: w }))),
    (pv.blocking || []).length > 0 && h('ul', { class: 'errors' }, pv.blocking.map(w => h('li', { text: w }))),
    h('p', { class: 'hint', text: 'This is your own bookkeeping record: not a tax invoice and not proof of payment.' }),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'button primary', 'data-testid': 'confirm-save', disabled: busy || !pv.valid, onclick: onConfirm, text: 'Yes, save this' }),
      h('button', { type: 'button', class: 'button quiet', onclick: onCancel, text: 'Back to editing' })));
}
