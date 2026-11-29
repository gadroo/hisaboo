// Statements and exports: plain text rows, every cell escaped through csvCell (formula-safe).
// Amounts are rendered from integer paise; nothing here parses user text.
import { csvRows, decimalRupees, decimalSigned, formatQty3 } from '../money.js';

const NOT_PROOF = 'PERSONAL BOOKKEEPING RECORD: user-entered, not a tax invoice, not verified, not proof of payment or debt';
export const directionLabel = (role, balance) => (balance === 0 ? 'settled' : role === 'customer' ? (balance > 0 ? 'customer owes you' : 'advance / credit from customer') : (balance > 0 ? 'you owe supplier' : 'advance paid to supplier'));

export function partyStatement(view, partyId, role) {
  const party = view.get(partyId);
  if (!party || party.kind !== 'party') throw new Error('Choose a saved party.');
  const rows = view.ledger(partyId, role);
  const position = view.position(partyId)[role];
  const profile = view.profile();
  return csvRows([
    [NOT_PROOF],
    ['Business', profile?.name || '(not set)'],
    ['Party', party.latest.data.name],
    ['Account', role === 'customer' ? 'Customer receivable' : 'Supplier payable'],
    ['Balance INR', decimalSigned(position.balancePaise), directionLabel(role, position.balancePaise)],
    ['Unallocated receipts/payments INR', decimalRupees(position.unallocatedPaise)],
    [],
    ['Date', 'Type', 'Number', 'Reference', 'Status', 'Amount INR', 'Effect on balance INR', 'Running balance INR', 'Revision', 'Note'],
    ...rows.map(row => [row.date, row.type, row.number, row.reference, row.status === 'void' ? 'VOID (no effect)' : 'active', decimalRupees(row.amountPaise), decimalSigned(row.deltaPaise), decimalSigned(row.balancePaise), row.revision, row.note]),
  ]);
}

export function summaryCsv(view, range = {}) {
  const s = view.summary(range);
  return csvRows([
    [NOT_PROOF],
    ['Period', range.from || 'start', range.to || 'today'],
    ['Sales INR', decimalRupees(s.sales), `${s.salesCount} invoices`],
    ['Purchases INR', decimalRupees(s.purchases), `${s.purchasesCount} bills`],
    ['Received from customers INR', decimalRupees(s.receipts)],
    ['Paid to suppliers INR', decimalRupees(s.payments)],
    [],
    ['Receivable (customers owe you) INR', decimalRupees(s.receivable.owedPaise), `${s.receivable.accounts} accounts`],
    ['Advances / credit held for customers INR', decimalRupees(s.receivable.advancePaise)],
    ['Payable (you owe suppliers) INR', decimalRupees(s.payable.owedPaise), `${s.payable.accounts} accounts`],
    ['Advances paid to suppliers INR', decimalRupees(s.payable.advancePaise)],
    ['Receivable and payable are shown separately and never netted.'],
  ]);
}

// Export columns match the import mapping synonyms, so an export can be re-imported.
export function partiesCsv(view) {
  return csvRows([['name', 'role', 'phone', 'address', 'tax id', 'note'], ...view.parties().map(doc => { const d = doc.latest.data; return [d.name, d.roles.join('+'), d.phone, d.address, d.taxId, d.note]; })]);
}
export function itemsCsv(view) {
  return csvRows([['name', 'unit', 'sale price', 'purchase price', 'tax rate %', 'hsn', 'track stock', 'opening stock', 'current stock'], ...view.items().map(doc => {
    const d = doc.latest.data;
    return [d.name, d.unit, d.salePaise == null ? '' : decimalRupees(d.salePaise), d.purchasePaise == null ? '' : decimalRupees(d.purchasePaise), d.taxBp == null ? '' : d.taxBp / 100, d.hsn, d.tracked ? 'yes' : 'no', '', d.tracked ? formatQty3(view.stock(doc.docId)) : ''];
  })]);
}
export function stockCsv(view) {
  return csvRows([[NOT_PROOF], ['Item', 'Unit', 'Tracked', 'Stock on hand'], ...view.items().map(doc => [doc.latest.data.name, doc.latest.data.unit, doc.latest.data.tracked ? 'yes' : 'no (service/untracked)', doc.latest.data.tracked ? formatQty3(view.stock(doc.docId)) : ''])]);
}
export function ledgerCsv(view) {
  const out = [];
  for (const kind of ['sale', 'purchase', 'receipt', 'payment', 'refund']) for (const doc of view.list(kind)) {
    const d = doc.latest.data;
    out.push([d.date, kind === 'sale' || kind === 'purchase' ? kind : kind === 'receipt' ? 'receipt' : kind === 'payment' ? 'payment' : 'refund', d.partyName, kind === 'sale' || kind === 'purchase' ? decimalRupees(d.totalPaise) : decimalRupees(d.amountPaise), d.number, d.note, doc.latest.status]);
  }
  return csvRows([[NOT_PROOF], ['date', 'type', 'party', 'amount', 'reference', 'note', 'status'], ...out.sort((a, b) => a[0].localeCompare(b[0]))]);
}
