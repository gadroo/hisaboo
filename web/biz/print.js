// Printable invoice / bill / receipt as DOM built with textContent only (no HTML strings), so names, notes and
// OCR text cannot inject markup. "Print" opens the browser's own print dialog; "Save as PDF" is that dialog's
// destination. hisaboo itself does not generate a PDF file. The page is labelled a bookkeeping record, not a tax invoice.
import { h } from '../dom.js';
import { decimalRupees, formatMoney, formatQty3, formatBp } from '../money.js';

const money = paise => formatMoney(paise);
const row = (label, value, cls = '') => h('tr', { class: cls }, h('th', { text: label }), h('td', { text: value }));

export function printableDocument(view, docId) {
  const doc = view.get(docId);
  if (!doc || !['sale', 'purchase', 'receipt', 'payment', 'refund'].includes(doc.kind)) throw new Error('Choose a sale, purchase or receipt to print.');
  const data = doc.latest.data;
  const profile = view.profile();
  const void_ = doc.latest.status === 'void';
  const title = { sale: 'Invoice', purchase: 'Purchase bill', receipt: 'Receipt', payment: 'Payment voucher', refund: 'Refund' }[doc.kind];
  const root = h('article', { class: 'print-doc', 'data-testid': 'print-doc' },
    void_ && h('p', { class: 'print-void', text: 'VOID — this document was cancelled and has no effect on any balance.' }),
    h('header', { class: 'print-head' },
      h('div', {}, h('h2', { text: profile?.name || '(business name not set)' }), profile?.address && h('p', { class: 'pre', text: profile.address }), profile?.phone && h('p', { text: `Phone: ${profile.phone}` }), profile?.taxId && h('p', { text: `Tax ID (as entered, not verified): ${profile.taxId}` })),
      h('div', { class: 'print-meta' }, h('h3', { text: title }), h('p', { text: `No. ${data.number}` }), h('p', { text: `Date: ${data.date}` }), data.reference && h('p', { text: `Ref: ${data.reference}` }))),
    h('p', { class: 'print-party' }, h('strong', { text: doc.kind === 'purchase' || doc.kind === 'payment' ? 'Supplier: ' : 'Customer: ' }), data.partyName));
  if (doc.kind === 'sale' || doc.kind === 'purchase') {
    const rows = data.lines.map((line, index) => h('tr', {},
      h('td', { text: String(index + 1) }), h('td', { text: line.name + (line.hsn ? ` (HSN/SAC ${line.hsn})` : '') }),
      h('td', { class: 'num', text: `${formatQty3(line.qty3)} ${line.unit}` }), h('td', { class: 'num', text: money(line.ratePaise) }),
      h('td', { class: 'num', text: line.discountPaise ? `${money(line.discountPaise)}${line.discountBp != null ? ` (${formatBp(line.discountBp)})` : ''}` : '—' }),
      h('td', { class: 'num', text: line.taxBp == null ? '—' : `${formatBp(line.taxBp)} = ${money(line.taxPaise)}` }),
      h('td', { class: 'num', text: money(line.totalPaise) })));
    root.append(data.amountOnly
      ? h('p', { text: 'Amount-only entry (no item lines).' })
      : h('table', { class: 'print-lines' }, h('thead', {}, h('tr', {}, ['#', 'Item', 'Qty', 'Rate', 'Discount', 'Tax (as entered)', 'Amount'].map(label => h('th', { text: label })))), h('tbody', {}, rows)));
    const paid = void_ ? 0 : view.allocated(docId);
    const totals = h('table', { class: 'print-totals' }, row('Total', money(data.totalPaise), 'grand'));
    if (!void_) { totals.append(row('Received / paid against this document', money(paid)), row(doc.kind === 'sale' ? 'Balance due from customer' : 'Balance you owe supplier', money(data.totalPaise - paid), 'grand')); }
    root.append(totals);
  } else {
    root.append(h('table', { class: 'print-totals' }, row('Amount', money(data.amountPaise), 'grand'), data.mode && row('Mode', data.mode), data.allocations?.length ? row('Applied to', data.allocations.map(alloc => `${view.get(alloc.docId)?.latest.data.number || alloc.docId}: ${money(alloc.paise)}`).join('; ')) : row('Applied to', 'Not applied to a document (kept as credit/advance)')));
  }
  if (data.note) root.append(h('p', { class: 'pre', text: `Note: ${data.note}` }));
  root.append(h('p', { class: 'print-foot', text: 'Bookkeeping record from hisaboo: user-entered figures. Not a GST/tax invoice, not e-invoicing, not verified or proof of payment. Prices are tax-exclusive; tax shown only where the user typed a rate.' }));
  return root;
}
export const plainAmount = decimalRupees;
