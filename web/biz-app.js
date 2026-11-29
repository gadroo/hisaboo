// hisaboo Business screens. This file coordinates; it owns no business rules. Every write goes through BusinessBook
// (one atomic confirm); voice, OCR and imports only ever produce drafts or previews that a person confirms.
import { h, clear } from './dom.js';
import { formatMoney, formatQty3, csvRows } from './money.js';
import { BusinessBook, newBizDraft, BACKUP_FORMAT } from './biz/book.js';
import { openBusinessStore, BUSINESS_DB } from './biz/store.js';
import { editorFor, reviewPanel, showErrors, field, select, textInput, checkbox, partyLabel } from './biz/ui.js';
import { directionLabel, partyStatement, summaryCsv, partiesCsv, itemsCsv, stockCsv, ledgerCsv } from './biz/statements.js';
import { VoiceFlow } from './biz/voice-flow.js';
import { SpeechSession, describeProviders, voicesForLanguage } from './speech-session.js';
import { loadVoicePref, saveVoicePref } from './voice-pref.js';
import { TARGETS, suggestMapping, readFile, buildImportPlan, errorReportCsv } from './biz/import.js';
import { extractBill, candidateToPurchaseDraft } from './biz/bill-extract.js';
import { printableDocument } from './biz/print.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
// ?db=<name> selects a disposable database for tests. Only a safe name is accepted; the default is the real business book.
const dbName = /^[a-z0-9-]{3,40}$/.test(params.get('db') || '') ? params.get('db') : BUSINESS_DB;
const testMode = dbName !== BUSINESS_DB;
const TABS = [['home', 'Home'], ['entry', 'New entry'], ['docs', 'Documents'], ['parties', 'Parties'], ['items', 'Items & stock'], ['import', 'Import & scan'], ['settings', 'Settings & voice']];
const KINDS = [['sale', 'Sale / invoice'], ['purchase', 'Purchase bill'], ['receipt', 'Receipt from customer'], ['payment', 'Payment to supplier'], ['refund', 'Refund (cash returned)'], ['stockAdjust', 'Stock adjustment']];
const money = formatMoney;

const state = { book: null, view: null, tab: 'home', draft: null, pv: null, busy: false, language: 'hi-IN', docOpen: null, statement: null, scan: null, importState: null, restore: null, reply: '', inputMode: 'hosted', speechMode: 'off', auditioned: new Set(), voice: '', voiceNote: '', transcript: '' };
let session; let flow; let statusTimer; let scanAbort = null;
const lastDownload = { value: null };
if (testMode) window.__hisabooTest = { state, lastDownload, get view() { return state.view; }, get flow() { return flow; }, get session() { return session; } };

function announce(message) {
  const node = $('status'); node.textContent = message; node.classList.add('show');
  clearTimeout(statusTimer); statusTimer = setTimeout(() => node.classList.remove('show'), 5000);
}
function download(name, text, type = 'text/csv;charset=utf-8') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.setAttribute('download', name);
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1500);
  if (testMode) lastDownload.value = { name, type, text };
  announce(`${name} downloaded. It contains private business data.`);
}
async function refresh() { state.view = await state.book.view(); render(); }
function setTab(tab) { if (state.tab === tab) return; session?.setContext(); state.tab = tab; state.statement = null; render(); $('app').focus({ preventScroll: true }); }
function newContext() { session?.setContext(); }

// ------------------------------------------------------------------ shell
function renderTabs() {
  const nav = clear($('tabs'));
  TABS.forEach(([id, label]) => nav.append(h('button', { type: 'button', 'data-testid': `tab-${id}`, 'aria-current': state.tab === id ? 'page' : null, onclick: () => setTab(id), text: label })));
}
function render() {
  renderTabs();
  const app = clear($('app'));
  const view = state.view;
  const panels = { home, entry, docs, parties, items, import: importTab, settings };
  app.append(h('div', { class: 'panel', 'data-testid': `panel-${state.tab}` }, panels[state.tab](view)));
}

// ------------------------------------------------------------------ home
function tile(label, value, warn = false) { return h('div', { class: `tile${warn ? ' warn' : ''}` }, h('span', { text: label }), h('strong', { text: value })); }
function home(view) {
  const s = view.summary();
  const empty = view.entries.length === 0;
  const profile = view.profile();
  return [
    h('section', { class: 'card' }, h('p', { class: 'eyebrow', text: 'Business book' }), h('h1', { text: profile?.name || 'Your business book' }),
      h('p', { text: empty ? 'Nothing is saved yet. Add your business profile, then parties and items, or import a file. No example data is saved for you.' : 'Figures below come only from entries you confirmed. Customer receivables and supplier payables are kept apart and never netted.' }),
      h('div', { class: 'tiles', 'data-testid': 'summary-tiles' }, tile('Sales', money(s.sales)), tile('Purchases', money(s.purchases)), tile('Received from customers', money(s.receipts)), tile('Paid to suppliers', money(s.payments)),
        tile('Customers owe you', money(s.receivable.owedPaise)), tile('Customer advances / credit', money(s.receivable.advancePaise)), tile('You owe suppliers', money(s.payable.owedPaise)), tile('Advances paid to suppliers', money(s.payable.advancePaise))),
      s.negativeStock.length ? h('p', { class: 'hint', text: `Negative stock (explicitly allowed earlier): ${s.negativeStock.map(i => `${i.name} ${formatQty3(i.qty3)}`).join(', ')}` }) : null,
      s.outOfStock.length ? h('p', { class: 'hint', text: `Out of stock: ${s.outOfStock.map(i => i.name).join(', ')}` }) : null,
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', onclick: () => { state.draft = null; setTab('entry'); }, text: 'New entry' }), h('button', { type: 'button', class: 'button outline', 'data-testid': 'export-summary', onclick: () => download('summary.csv', summaryCsv(view)), text: 'Download summary CSV' }),
        !profile && h('button', { type: 'button', class: 'button outline', onclick: () => setTab('settings'), text: 'Set up business profile' }))),
    h('section', { class: 'card' }, h('h2', { text: 'Where your data lives' }), h('p', { text: 'Everything here is stored in this browser on this device (IndexedDB). It is not encrypted, not backed up, and anyone using this browser profile can see it. Clearing browser data erases it. Download a JSON backup from Settings regularly. The server never receives your ledger; only a short voice recording or reply text you choose to send for speech.' })),
  ];
}

// ------------------------------------------------------------------ entry (drafts, review, confirm, voice)
function ensureFlow() { flow ||= new VoiceFlow({ view: () => state.view, newDraft: (kind, overrides) => state.book.newDraft(kind, overrides), language: state.language }); return flow; }
function draftChanged() { state.pv = null; $('app').querySelector('[data-testid="review-slot"]')?.replaceChildren(); if (flow?.draft === state.draft) flow.adopt(state.draft); }

async function doPreview() {
  const draft = state.draft; const scope = $('app');
  const pv = await state.book.preview(draft);
  const slot = scope.querySelector('[data-testid="review-slot"]');
  showErrors(scope, pv.errors);
  if (!pv.valid && (pv.blocking || []).length === 0) { slot?.replaceChildren(); state.pv = null; return pv; }
  state.pv = pv;
  slot?.replaceChildren(reviewPanel(pv, { onConfirm: () => doConfirm(pv.digest), onCancel: () => { state.pv = null; slot.replaceChildren(); } }));
  if (pv.valid) { ensureFlow().draft = draft; flow.setReviewed(pv.digest); }
  slot?.scrollIntoView({ block: 'nearest' });
  return pv;
}
async function doConfirm(digest) {
  if (state.busy || !state.draft || !state.pv || state.pv.digest !== digest) return;
  state.busy = true;
  const draft = state.draft; const kind = draft.kind;
  try {
    const result = await state.book.confirm(draft, { confirmed: true, digest });
    const numbers = result.docs.map(d => d.number).filter(Boolean).join(', ');
    state.draft = null; state.pv = null; flow?.reset(); newContext();
    state.view = await state.book.view();
    const message = `Saved${numbers ? ` ${numbers}` : ''}${result.duplicate ? ' (this was already saved; nothing was added twice)' : ''}.`;
    reply(message);
    if (kind === 'sale' && result.docs[0]) { state.docOpen = result.docs[0].docId; state.tab = 'docs'; }
    render(); announce(message);
  } catch (error) { showErrors($('app'), { _: error.message }); announce(`Not saved: ${error.message}`); }
  finally { state.busy = false; }
}
function reply(text) {
  state.reply = text;
  const node = $('app')?.querySelector('[data-testid="reply"]'); if (node) node.textContent = text;
  session?.speak(text).catch(() => {});
}

function startDraft(kind) { newContext(); state.pv = null; flow?.reset(); state.draft = state.book.newDraft(kind === 'stockAdjust' ? 'stockAdjust' : kind); }

async function processUtterance(text, source) {
  const f = ensureFlow(); f.setLanguage(state.language);
  state.transcript = text;
  const result = f.handle(text);
  if (result.action === 'discard') { state.draft = null; state.pv = null; }
  else if (result.draft) state.draft = result.draft;
  state.tab = 'entry'; render();
  reply(result.reply);
  if (result.action === 'review' && state.draft) await doPreview();
  else if (result.action === 'confirm') {
    if (state.pv && state.pv.digest === result.digest && flow.reviewedDigest === result.digest) await doConfirm(result.digest);
    else reply('The details changed. Please review again.');
  }
  if (result.action === 'balance') { const node = $('app').querySelector('[data-testid="reply"]'); if (node) node.textContent = result.reply; }
  return result;
}

function voicePanel() { return h('div', { 'data-testid': 'voice-host' }, voiceInner()); }
function refreshVoice() { const host = $('app')?.querySelector('[data-testid="voice-host"]'); if (host) host.replaceChildren(voiceInner()); }
function voiceInner() {
  const st = session?.state || 'idle';
  const options = session ? session.inputOptions() : [];
  const current = options.find(o => o.id === state.inputMode);
  const area = h('textarea', { rows: 2, maxlength: 1000, 'data-testid': 'utterance', placeholder: state.language.startsWith('hi') ? 'जैसे: Ramesh ko 5 kg rice becha 60 rupaye kilo, 200 mile' : 'e.g. Sold 5 kg rice to Ramesh at 60 per kg, received 200' });
  area.value = state.transcript; area.addEventListener('input', () => { state.transcript = area.value; });
  const consent = h('input', { type: 'checkbox', id: 'voice-consent', 'data-testid': 'voice-consent' });
  consent.checked = session ? !session.needsConsent(state.inputMode) : false;
  consent.addEventListener('change', () => { if (consent.checked) session.grantConsent(state.inputMode); else session.consented.delete(`stt:${current.providerId}`); });
  return h('div', { class: 'voice-box' },
    h('label', { for: 'utterance-field', class: 'sr-only', text: 'What happened?' }),
    area,
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'button primary', 'data-testid': 'use-typed', onclick: () => processUtterance(area.value, 'typed'), text: 'Use these words' }),
      st === 'recording' || st === 'listening' ? h('button', { type: 'button', class: 'button outline', 'data-testid': 'voice-stop', onclick: () => session.stop(), text: 'Stop' }) : h('button', { type: 'button', class: 'button outline', 'data-testid': 'voice-mic', disabled: !current?.available, onclick: () => session.start(state.inputMode), text: '🎙 Speak' }),
      st !== 'idle' && h('button', { type: 'button', class: 'button quiet', 'data-testid': 'voice-cancel', onclick: () => { session.cancel(); announce('Cancelled. Nothing was sent or saved.'); }, text: 'Cancel' })),
    h('div', { class: 'check' }, consent, h('label', { for: 'voice-consent', text: current ? `I understand: ${current.disclosure} Nothing is saved until I confirm.` : 'Voice options are loading.' })),
    h('p', { class: 'hint', 'data-testid': 'voice-state', text: `Voice: ${st}. ${current && !current.available ? current.reason : ''} You can always type instead.` }),
    h('p', { class: 'reply', 'data-testid': 'reply', 'aria-live': 'polite', text: state.reply || 'Say a sale, purchase, receipt or payment, or ask “Ramesh ka kitna baaki hai?”. I will ask for anything missing, one question at a time, and nothing is saved until you check and say yes.' }));
}

function entry(view) {
  const draft = state.draft;
  const slot = h('div', { 'data-testid': 'review-slot' });
  const kinds = h('div', { class: 'actions' }, KINDS.map(([id, label]) => h('button', { type: 'button', class: `button ${draft?.kind === id ? 'primary' : 'outline'}`, 'data-testid': `kind-${id}`, onclick: () => { startDraft(id); render(); }, text: label })));
  const needParties = view.parties().length === 0;
  return [
    h('section', { class: 'card' }, h('h2', { text: 'Speak or type' }), voicePanel()),
    h('section', { class: 'card' }, h('h2', { text: draft ? KINDS.find(k => k[0] === draft.kind)?.[1] || draft.kind : 'New entry' }), kinds,
      needParties && !draft ? h('p', { class: 'hint', text: 'Add a customer or supplier under Parties first.' }) : null,
      draft ? h('div', {}, editorFor(draft, view, draftChanged), h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'button primary', 'data-testid': 'review-btn', onclick: doPreview, text: 'Review' }),
        h('button', { type: 'button', class: 'button quiet', 'data-testid': 'discard-draft', onclick: () => { state.draft = null; state.pv = null; flow?.reset(); newContext(); render(); announce('Draft discarded. Nothing was saved.'); }, text: 'Discard draft' })), slot)
        : h('p', { class: 'empty-state', text: 'Choose what to record above, or use your voice.' })),
  ];
}

// ------------------------------------------------------------------ documents
const DOC_KINDS = ['sale', 'purchase', 'receipt', 'payment', 'refund'];
function docs(view) {
  const list = DOC_KINDS.flatMap(kind => view.list(kind)).sort((a, b) => b.latest.data.date.localeCompare(a.latest.data.date) || b.revisions[0].createdAt.localeCompare(a.revisions[0].createdAt));
  const out = [h('section', { class: 'card' }, h('h2', { text: 'Documents' }), h('p', { class: 'hint', text: 'Corrections add a new revision; voids keep the document visible with no effect. A void never creates a refund.' }),
    list.length ? h('div', { class: 'list', 'data-testid': 'doc-list' }, list.map(doc => docCard(view, doc))) : h('p', { class: 'empty-state', text: 'No documents yet.' }))];
  if (state.docOpen && view.get(state.docOpen)) out.push(docDetail(view, state.docOpen));
  return out;
}
function docCard(view, doc) {
  const d = doc.latest.data; const void_ = doc.latest.status === 'void';
  const amount = d.totalPaise ?? d.amountPaise;
  const label = { sale: 'Invoice', purchase: 'Purchase bill', receipt: 'Receipt', payment: 'Payment', refund: 'Refund' }[doc.kind];
  const extra = !void_ && (doc.kind === 'sale' || doc.kind === 'purchase') ? `Outstanding ${money(view.outstanding(doc.docId))}` : !void_ && (doc.kind === 'receipt' || doc.kind === 'payment') ? `Unapplied ${money(view.unallocated(doc.docId))}` : '';
  return h('article', { class: 'item', 'data-testid': 'doc', 'data-doc': doc.docId },
    h('h3', { text: `${label} ${d.number} · ${d.partyName}` }),
    h('p', {}, h('span', { class: `chip${void_ ? ' void' : ''}`, text: void_ ? 'VOID' : 'active' }), ` ${d.date} · ${money(amount)} · revision ${doc.latest.revision}${extra ? ` · ${extra}` : ''}`),
    h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'button outline', onclick: () => { state.docOpen = doc.docId; render(); }, text: 'Open' }),
      !void_ && h('button', { type: 'button', class: 'button outline', 'data-testid': 'doc-edit', onclick: () => { newContext(); state.book.editDraft(doc.docId).then(draft => { state.draft = draft; state.pv = null; flow?.reset(); state.tab = 'entry'; render(); }).catch(e => announce(e.message)); }, text: 'Correct' }),
      !void_ && h('button', { type: 'button', class: 'button danger', 'data-testid': 'doc-void', onclick: () => { newContext(); state.draft = state.book.newDraft('void', { targetId: doc.docId, baseRevision: doc.latest.revision }); state.pv = null; flow?.reset(); state.tab = 'entry'; render(); }, text: 'Void' }),
      h('button', { type: 'button', class: 'button outline', 'data-testid': 'doc-print', onclick: () => printDoc(doc.docId), text: 'Print / Save as PDF' })));
}
function docDetail(view, id) {
  const doc = view.get(id);
  return h('section', { class: 'card', 'data-testid': 'doc-detail' }, h('h2', { text: `History of ${doc.latest.data.number}` }),
    h('ol', {}, view.history(id).map(rev => h('li', { text: `Revision ${rev.revision} · ${new Date(rev.createdAt).toLocaleString('en-IN')} · ${rev.status}${rev.reason ? ` · reason: ${rev.reason}` : ''} · total ${money(rev.data.totalPaise ?? rev.data.amountPaise)}` }))),
    h('button', { type: 'button', class: 'button quiet', onclick: () => { state.docOpen = null; render(); }, text: 'Close' }));
}
function printDoc(id) {
  const area = clear($('print-area'));
  area.append(printableDocument(state.view, id)); area.hidden = false;
  announce('Opening the print dialog. Choose “Save as PDF” as the destination to keep a PDF copy.');
  const done = () => { area.hidden = true; window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  if (testMode) { window.__printed = id; return; }
  setTimeout(() => window.print(), 50);
}

// ------------------------------------------------------------------ parties
function balanceChips(view, id) {
  const pos = view.position(id); const out = [];
  for (const role of ['customer', 'supplier']) {
    const side = pos[role]; if (!side.invoicedPaise && !side.settledPaise && !side.refundedPaise) continue;
    out.push(h('span', { class: `chip ${side.balancePaise > 0 ? 'owe' : side.balancePaise < 0 ? 'adv' : ''}`, 'data-testid': `bal-${role}`, text: `${role === 'customer' ? 'Customer' : 'Supplier'}: ${money(Math.abs(side.balancePaise))} ${directionLabel(role, side.balancePaise)}` }), ' ');
  }
  return out.length ? out : [h('span', { class: 'hint', text: 'No transactions yet' })];
}
function parties(view) {
  const list = view.parties();
  const out = [h('section', { class: 'card' }, h('h2', { text: 'Customers and suppliers' }), h('p', { class: 'hint', text: 'A party can be both. Names are never merged automatically: Hindi and Latin spellings are different names unless you edit them.' }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', 'data-testid': 'add-party', onclick: () => { newContext(); state.draft = state.book.newDraft('party'); state.pv = null; state.tab = 'entry'; render(); }, text: 'Add party' }),
      h('button', { type: 'button', class: 'button outline', onclick: () => download('parties.csv', partiesCsv(view)), text: 'Download parties CSV' })),
    list.length ? h('div', { class: 'list', 'data-testid': 'party-list' }, list.map(doc => h('article', { class: 'item', 'data-testid': 'party' },
      h('h3', { text: partyLabel(view, doc) }), h('p', {}, balanceChips(view, doc.docId)), doc.latest.data.phone && h('p', { text: `Phone: ${doc.latest.data.phone}` }),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button outline', onclick: () => { state.book.editDraft(doc.docId).then(d => { newContext(); state.draft = d; state.pv = null; state.tab = 'entry'; render(); }); }, text: 'Edit' }),
        ...doc.latest.data.roles.map(role => h('button', { type: 'button', class: 'button outline', 'data-testid': `statement-${role}`, onclick: () => { state.statement = { id: doc.docId, role }; render(); }, text: `${role === 'customer' ? 'Customer' : 'Supplier'} statement` }))))))
      : h('p', { class: 'empty-state', text: 'No parties yet. Add your first customer or supplier.' }))];
  if (state.statement) out.push(statementCard(view, state.statement));
  return out;
}
function statementCard(view, { id, role }) {
  const party = view.get(id); const rows = view.ledger(id, role); const side = view.position(id)[role];
  return h('section', { class: 'card', 'data-testid': 'statement' }, h('h2', { text: `${party.latest.data.name} · ${role === 'customer' ? 'customer receivable' : 'supplier payable'}` }),
    h('p', { 'data-testid': 'statement-balance', text: `Balance: ${money(Math.abs(side.balancePaise))} ${directionLabel(role, side.balancePaise)}. Unapplied receipts/payments: ${money(side.unallocatedPaise)}.` }),
    h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Date', 'Type', 'No.', 'Status', 'Amount', 'Running'].map(c => h('th', { text: c })))),
      h('tbody', {}, rows.map(r => h('tr', {}, h('td', { text: r.date }), h('td', { text: r.type }), h('td', { text: r.number }), h('td', { text: r.status === 'void' ? 'VOID' : 'active' }), h('td', { class: 'num', text: money(r.amountPaise) }), h('td', { class: 'num', text: `${money(Math.abs(r.balancePaise))}${r.balancePaise < 0 ? ' adv' : ''}` })))))),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button outline', 'data-testid': 'statement-csv', onclick: () => download(`statement-${role}-${party.latest.data.name.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 30)}.csv`, partyStatement(view, id, role)), text: 'Download statement CSV' }),
      h('button', { type: 'button', class: 'button quiet', onclick: () => { state.statement = null; render(); }, text: 'Close' })));
}

// ------------------------------------------------------------------ items & stock
function items(view) {
  const list = view.items();
  const out = [h('section', { class: 'card' }, h('h2', { text: 'Items and stock' }), h('p', { class: 'hint', text: 'Stock is calculated from your confirmed sales, purchases and adjustments. Services (not stock-tracked) never change stock. Tax rate and HSN are only what you type; nothing is looked up.' }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', 'data-testid': 'add-item', onclick: () => { newContext(); state.draft = state.book.newDraft('item'); state.pv = null; state.tab = 'entry'; render(); }, text: 'Add item' }),
      h('button', { type: 'button', class: 'button outline', onclick: () => download('stock.csv', stockCsv(view)), text: 'Stock CSV' }), h('button', { type: 'button', class: 'button outline', onclick: () => download('items.csv', itemsCsv(view)), text: 'Items CSV' })),
    list.length ? h('div', { class: 'list', 'data-testid': 'item-list' }, list.map(doc => {
      const d = doc.latest.data;
      return h('article', { class: 'item', 'data-testid': 'item' }, h('h3', { text: `${d.name} (${d.unit})` }),
        h('p', { 'data-testid': 'stock', text: d.tracked ? `On hand: ${formatQty3(view.stock(doc.docId))} ${d.unit}` : 'Service / stock not tracked' }),
        h('p', { text: `Sale ${d.salePaise == null ? '—' : money(d.salePaise)} · Purchase ${d.purchasePaise == null ? '—' : money(d.purchasePaise)}${d.taxBp != null ? ` · Tax ${d.taxBp / 100}% (typed)` : ''}${d.hsn ? ` · HSN/SAC ${d.hsn}` : ''}` }),
        h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button outline', onclick: () => { state.book.editDraft(doc.docId).then(dr => { newContext(); state.draft = dr; state.pv = null; state.tab = 'entry'; render(); }); }, text: 'Edit' }),
          d.tracked && h('button', { type: 'button', class: 'button outline', 'data-testid': 'adjust-stock', onclick: () => { newContext(); state.draft = state.book.newDraft('stockAdjust', { itemId: doc.docId }); state.pv = null; state.tab = 'entry'; render(); }, text: 'Adjust stock' }),
          d.tracked && h('button', { type: 'button', class: 'button outline', onclick: () => { state.moves = state.moves === doc.docId ? null : doc.docId; render(); }, text: 'Movements' })),
        state.moves === doc.docId ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, h('tbody', {}, view.movements(doc.docId).map(m => h('tr', {}, h('td', { text: m.date }), h('td', { text: m.type }), h('td', { text: m.number }), h('td', { class: 'num', text: formatQty3(m.qty3) }), h('td', { text: m.status === 'void' ? 'VOID' : '' })))))) : null);
    })) : h('p', { class: 'empty-state', text: 'No items yet. Add items you sell or buy.' }))];
  return out;
}

// ------------------------------------------------------------------ import & scan
async function readChosen(file, limit) {
  if (file.size > limit) throw new Error(`This file is larger than the ${Math.round(limit / 1024 / 1024)} MB limit.`);
  return new Uint8Array(await file.arrayBuffer());
}
function importTab(view) {
  return [csvImportCard(view), restoreCard(view), scanCard(view)];
}
function csvImportCard(view) {
  const s = state.importState || (state.importState = { target: 'parties', file: null, mapping: {}, dateFormat: 'iso', createMissingParties: false, skipInvalid: false, plan: null, pv: null, error: '', done: '' });
  const body = [];
  const input = h('input', { type: 'file', accept: '.csv,.txt,text/csv', 'data-testid': 'csv-file', 'aria-label': 'CSV file' });
  input.addEventListener('change', async () => {
    s.error = ''; s.plan = null; s.pv = null; s.done = '';
    const f = input.files[0]; if (!f) return;
    try { const bytes = await readChosen(f, 2 * 1024 * 1024); s.file = readFile(bytes, f.name); s.mapping = suggestMapping(s.target, s.file.headers); }
    catch (e) { s.file = null; s.error = e.message; }
    render();
  });
  body.push(field('What is in this file?', select(Object.entries(TARGETS).map(([id, t]) => [id, t.label]), s.target, v => { s.target = v; s.plan = null; s.pv = null; if (s.file) s.mapping = suggestMapping(v, s.file.headers); render(); }, { 'data-testid': 'csv-target' })), field('Choose a CSV file (max 2 MB, 5000 rows)', input));
  if (s.error) body.push(h('p', { class: 'field-error', 'data-testid': 'import-error', text: s.error }));
  if (s.file) {
    body.push(h('p', { class: 'hint', text: `${s.file.name}: ${s.file.rowCount} rows, ${s.file.headers.length} columns. ${s.file.warning || ''}` }));
    const headerOptions = [['-1', '— not in file —'], ...s.file.headers.map((c, i) => [String(i), c || `(column ${i + 1})`])];
    body.push(h('div', { class: 'form-grid' }, Object.entries(TARGETS[s.target].fields).map(([key, label]) => field(`${label}${TARGETS[s.target].required.includes(key) ? ' *' : ''}`, select(headerOptions, String(s.mapping[key] ?? -1), v => { s.mapping[key] = Number(v); s.plan = null; s.pv = null; render(); }, { 'data-testid': `map-${key}` })))));
    if (s.target === 'ledger') body.push(field('Date format in the file', select([['iso', 'YYYY-MM-DD'], ['dmy', 'DD/MM/YYYY'], ['mdy', 'MM/DD/YYYY']], s.dateFormat, v => { s.dateFormat = v; s.plan = null; render(); })), checkbox('Create missing customers/suppliers named in the file', s.createMissingParties, v => { s.createMissingParties = v; s.plan = null; render(); }));
    body.push(checkbox('Skip rows with problems (otherwise nothing is imported until the file is fixed)', s.skipInvalid, v => { s.skipInvalid = v; s.plan = null; s.pv = null; render(); }));
    body.push(h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', 'data-testid': 'csv-preview', onclick: async () => { try { state.view = await state.book.view(); s.plan = buildImportPlan({ target: s.target, file: s.file, mapping: s.mapping, view: state.view, dateFormat: s.dateFormat, createMissingParties: s.createMissingParties, skipInvalid: s.skipInvalid }); s.pv = await state.book.previewBatch(s.plan.batch); s.error = ''; } catch (e) { s.plan = null; s.error = e.message; } render(); }, text: 'Preview import' })));
  }
  if (s.plan) {
    const c = s.plan.counts;
    body.push(h('div', { class: 'review-panel', 'data-testid': 'import-preview' }, h('h3', { text: 'Import preview: nothing is saved yet' }), h('p', { 'data-testid': 'import-counts', text: `${c.ok} ready · ${c.duplicate} already in your book · ${c.error} with problems` }),
      h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Line', 'Status', 'Message'].map(t => h('th', { text: t })))), h('tbody', {}, s.plan.rows.slice(0, 30).map(r => h('tr', {}, h('td', { text: String(r.line) }), h('td', { text: r.status }), h('td', { text: r.messages.join(' ') })))))),
      s.plan.rows.length > 30 && h('p', { class: 'hint', text: `Showing the first 30 of ${s.plan.rows.length} rows.` }),
      (s.plan.batch.warnings || []).length ? h('ul', { class: 'warnings' }, s.plan.batch.warnings.map(w => h('li', { text: w }))) : null,
      s.pv && !s.pv.valid ? h('p', { class: 'errors', text: (s.pv.blocking || [])[0] || '' }) : null, !s.plan.canConfirm ? h('p', { class: 'errors', text: s.plan.reason }) : null,
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', 'data-testid': 'csv-confirm', disabled: !s.plan.canConfirm || !s.pv?.valid || state.busy, onclick: async () => { state.busy = true; try { const r = await state.book.confirmBatch(s.plan.batch, { confirmed: true, digest: s.pv.digest }); s.done = r.duplicate ? 'This import was already applied; nothing was added twice.' : `Imported ${r.count} records.`; s.plan = null; s.pv = null; s.file = null; state.view = await state.book.view(); announce(s.done); } catch (e) { s.error = e.message; s.plan = null; s.pv = null; state.view = await state.book.view().catch(() => state.view); } finally { state.busy = false; } render(); }, text: 'Confirm import' }),
        c.error + c.duplicate > 0 && h('button', { type: 'button', class: 'button outline', onclick: () => download('import-problems.csv', errorReportCsv(s.plan)), text: 'Download problem report' }))));
  }
  if (s.done) body.push(h('p', { 'data-testid': 'import-done', text: s.done }));
  return h('section', { class: 'card', 'data-testid': 'csv-import' }, h('h2', { text: 'Import from a CSV file' }), h('p', { class: 'hint', text: 'Works with any CSV whose columns you map yourself. Files are read in this browser. hisaboo does not claim compatibility with any other app’s export format; it connects to no other service.' }), ...body);
}
function restoreCard() {
  const s = state.restore || (state.restore = { text: '', plan: null, error: '', done: '' });
  const input = h('input', { type: 'file', accept: '.json,application/json', 'data-testid': 'restore-file', 'aria-label': 'hisaboo business backup file' });
  input.addEventListener('change', async () => {
    s.error = ''; s.plan = null; s.done = ''; const f = input.files[0]; if (!f) return;
    try { if (f.size > 25 * 1024 * 1024) throw new Error('This file is larger than the 25 MB backup limit.'); s.text = await f.text(); s.plan = await state.book.previewRestore(s.text); } catch (e) { s.error = e.message; s.text = ''; }
    render();
  });
  return h('section', { class: 'card', 'data-testid': 'restore' }, h('h2', { text: 'Backup and restore' }), h('p', { class: 'hint', text: 'A backup is a JSON file you keep. It is not encrypted and contains all your business data. Restoring adds missing records and skips ones you already have; it never overwrites.' }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button outline', 'data-testid': 'backup-download', onclick: async () => download(`hisaboo-business-backup-${new Date().toISOString().slice(0, 10)}.json`, await state.book.backup(), 'application/json'), text: 'Download backup (JSON)' })),
    field('Restore from a backup file', input),
    s.error ? h('p', { class: 'field-error', 'data-testid': 'restore-error', text: s.error }) : null,
    s.plan ? h('div', { class: 'review-panel', 'data-testid': 'restore-preview' }, h('p', { text: `${s.plan.toAdd.length} records would be added, ${s.plan.same} already present, ${s.plan.conflicts.length} conflicting.` }), s.plan.conflicts.length ? h('p', { class: 'errors', text: 'Some records conflict with what is saved, so nothing can be restored.' }) : null,
      h('button', { type: 'button', class: 'button primary', 'data-testid': 'restore-confirm', disabled: s.plan.conflicts.length > 0, onclick: async () => { try { const r = await state.book.restore(s.text, { confirmed: true }); s.done = r.added ? `Restored ${r.added} records.` : 'Nothing new to restore (already applied).'; s.plan = null; state.view = await state.book.view(); } catch (e) { s.error = e.message; } render(); }, text: 'Confirm restore' })) : null,
    s.done ? h('p', { 'data-testid': 'restore-done', text: s.done }) : null);
}
function scanCard(view) {
  const s = state.scan || (state.scan = { language: 'hin+eng', rotate: 0, progress: '', raw: '', result: null, candidate: null, running: false, error: '', fileName: '', engine: '', bytes: null, kind: '' });
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/bmp,application/pdf,.pdf', 'data-testid': 'scan-file', 'aria-label': 'Bill image or PDF' });
  input.addEventListener('change', async () => {
    s.error = ''; s.raw = ''; s.candidate = null; s.bytes = null; const f = input.files[0]; if (!f) return;
    try { s.bytes = await readChosen(f, 12 * 1024 * 1024); s.fileName = f.name.slice(0, 80); s.kind = ''; } catch (e) { s.error = e.message; }
    render();
  });
  const run = async () => {
    if (!s.bytes || s.running) return;
    s.running = true; s.error = ''; s.progress = 'Starting the local reader…'; scanAbort = new AbortController(); render();
    try {
      const { isPdf, readPdf } = await import('./biz/pdf.js');
      const { scanImage } = await import('./biz/ocr.js');
      const onProgress = p => { const node = $('app').querySelector('[data-testid="scan-progress"]'); s.progress = p.ocr ? `Page ${p.page}/${p.pages}: ${p.ocr.status} ${Math.round(p.ocr.progress * 100)}%` : p.pages ? `PDF page ${p.page}/${p.pages}` : `${p.status} ${Math.round(p.progress * 100)}%`; if (node) node.textContent = s.progress; };
      if (isPdf(s.bytes)) { const r = await readPdf(s.bytes, { language: s.language, onProgress, signal: scanAbort.signal }); s.raw = r.text; s.engine = r.engine; s.kind = `PDF (${r.pageCount} pages: ${r.pages.map(p => p.source).join(', ')})`; }
      else { const r = await scanImage(s.bytes, { language: s.language, rotate: s.rotate, onProgress, signal: scanAbort.signal }); s.raw = r.text; s.engine = r.engine; s.kind = `image, OCR confidence ${r.confidence}%`; s.lineConf = r.lines.map(l => l.confidence); }
      s.progress = 'Done. Check and fix the text below.'; s.candidate = null;
    } catch (e) { s.error = e.message; s.progress = ''; }
    finally { s.running = false; scanAbort = null; render(); }
  };
  const out = [h('h2', { text: 'Scan or import a bill (image or PDF)' }),
    h('p', { class: 'hint', text: 'Reading happens in this browser with a bundled open-source engine (Tesseract.js, English and Hindi). The file is never uploaded. Accuracy depends on the photo: expect mistakes with blur, glare, curved paper or handwriting, and always check every number. PNG, JPEG, WebP, BMP (12 MB) or PDF (10 MB, 10 pages; up to 3 scanned pages).' }),
    field('Bill image or PDF', input),
    h('div', { class: 'form-grid' }, field('Language', select([['hin+eng', 'Hindi + English'], ['eng', 'English only']], s.language, v => { s.language = v; })), field('Rotate image', select([['0', 'No rotation'], ['90', '90° clockwise'], ['180', '180°'], ['270', '270° clockwise']], String(s.rotate), v => { s.rotate = Number(v); }))),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', 'data-testid': 'scan-run', disabled: !s.bytes || s.running, onclick: run, text: s.running ? 'Reading…' : 'Read this bill' }), s.running && h('button', { type: 'button', class: 'button outline', 'data-testid': 'scan-cancel', onclick: () => scanAbort?.abort(), text: 'Cancel' })),
    h('p', { class: 'progress', 'data-testid': 'scan-progress', role: 'status', text: s.progress })];
  if (s.error) out.push(h('p', { class: 'field-error', 'data-testid': 'scan-error', text: s.error }));
  if (s.raw || s.candidate) {
    const area = h('textarea', { rows: 10, 'data-testid': 'ocr-text', maxlength: 60000 }); area.value = s.raw; area.addEventListener('input', () => { s.raw = area.value; });
    out.push(h('div', {}, h('h3', { text: `Text read from ${s.fileName || 'the file'} (${s.kind})` }), h('p', { class: 'hint', text: 'This is what the reader saw, not what the bill says. Edit anything that is wrong before extracting.' }), area,
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', 'data-testid': 'extract', onclick: () => { s.candidate = extractBill(s.raw, { confidences: [] }); render(); }, text: 'Find bill details' }))));
  }
  if (s.candidate) out.push(candidateView(view, s));
  return h('section', { class: 'card', 'data-testid': 'scan' }, out);
}
function candidateView(view, s) {
  const c = s.candidate; const f = c.fields;
  const rows = [['Bill number', f.billNo?.value || '—'], ['Date', f.date ? (f.date.ambiguous ? `AMBIGUOUS: ${f.date.options.join(' or ')} (choose on the draft)` : f.date.value) : 'not found'], ['Supplier (suggestion only)', f.supplierName?.value || '—'], ['Printed total', f.totalPrinted ? money(f.totalPrinted.paise) : 'not found'], ['Sum of recognised lines', c.computedTotalPaise == null ? '—' : money(c.computedTotalPaise)], ['Printed tax', c.taxPrintedPaise ? money(c.taxPrintedPaise) : '—']];
  return h('div', { class: 'review-panel', 'data-testid': 'candidate' }, h('h3', { text: 'Candidate details — proposals, not saved' }),
    h('div', { class: 'review-rows' }, rows.map(([a, b]) => h('div', { class: 'review-row' }, h('span', { text: a }), h('strong', { text: b })))),
    c.lines.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Item', 'Qty', 'Rate', 'Amount', 'Flags'].map(t => h('th', { text: t })))), h('tbody', {}, c.lines.map(l => h('tr', {}, h('td', { text: l.description }), h('td', { text: l.qty }), h('td', { text: l.rate }), h('td', { text: l.amount }), h('td', { text: l.flags.join(', ') })))))) : null,
    c.warnings.length ? h('ul', { class: 'warnings', 'data-testid': 'candidate-warnings' }, c.warnings.map(w => h('li', { text: w }))) : null,
    h('p', { class: 'hint', text: 'Next: this opens a purchase draft you can edit line by line. You must choose the supplier, check every figure, review and confirm. Nothing is posted automatically.' }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button primary', 'data-testid': 'to-draft', onclick: () => { newContext(); state.draft = candidateToPurchaseDraft(c, state.view, (k, o) => state.book.newDraft(k, o)); state.pv = null; flow?.reset(); state.tab = 'entry'; render(); }, text: 'Open as purchase draft' })));
}

// ------------------------------------------------------------------ settings, backup links, voice settings
function settings(view) {
  const profile = view.profile();
  const out = [h('section', { class: 'card' }, h('h2', { text: 'Business profile' }), h('p', { class: 'hint', text: profile ? `${profile.name}${profile.address ? ` · ${profile.address.split('\n')[0]}` : ''}` : 'Not set up yet. Optional, but printed on your invoices.' }),
    h('button', { type: 'button', class: 'button primary', 'data-testid': 'edit-profile', onclick: () => { newContext(); const go = d => { state.draft = d; state.pv = null; state.tab = 'entry'; render(); }; if (profile) state.book.editDraft('profile').then(go); else go(state.book.newDraft('profile')); }, text: profile ? 'Edit profile' : 'Set up profile' })),
    h('section', { class: 'card' }, h('h2', { text: 'Exports' }), h('div', { class: 'actions' }, h('button', { type: 'button', class: 'button outline', 'data-testid': 'export-ledger', onclick: () => download('ledger.csv', ledgerCsv(view)), text: 'Ledger CSV' }))),
    voiceSettings()];
  return out;
}
function voiceSettings() {
  const stt = session.stt; const tts = session.tts;
  const voices = voicesForLanguage(tts.voices, state.language);
  const chosen = voices.find(v => v.id === state.voice);
  const inputSel = select(session.inputOptions().map(o => [o.id, o.label + (o.available ? '' : ' — unavailable')]), state.inputMode, v => { session.cancel(); state.inputMode = v; render(); }, { 'data-testid': 'input-mode' });
  const langSel = select([['hi-IN', 'Hindi / Hinglish'], ['en-IN', 'English']], state.language, v => { state.language = v; session.setLanguage(v); flow?.setLanguage(v); render(); }, { 'data-testid': 'language' });
  const sttList = (describeProviders(session.status, 'stt').others).map(p => `${p.label}${p.configured ? '' : ' (not configured on this server)'}`);
  return h('section', { class: 'card', 'data-testid': 'voice-settings' }, h('h2', { text: 'Voice' }),
    h('p', { class: 'hint', text: 'Voice input and spoken replies are chosen separately and each is configured on the server (STT_PROVIDER, TTS_PROVIDER). hisaboo never sends the same recording to a second company, and switching provider asks for consent again.' }),
    h('div', { class: 'form-grid' }, field('Language', langSel), field('Voice input', inputSel)),
    h('p', { 'data-testid': 'stt-provider', text: `Speech-to-text on this server: ${stt.active ? `${stt.active.label} (${stt.available ? 'configured' : 'not configured'}; ${stt.verification})` : stt.reason}. ${sttList.length ? `Other supported: ${sttList.join(', ')}.` : ''}` }),
    stt.active?.notes?.length ? h('p', { class: 'hint', text: stt.active.notes.join(' ') }) : null,
    h('p', { 'data-testid': 'tts-provider', text: `Spoken replies on this server: ${tts.active ? `${tts.active.label} (${tts.available ? 'configured' : 'not configured'}; ${tts.verification})` : tts.reason}.` }),
    tts.active?.deprecation ? h('p', { class: 'hint', text: tts.active.deprecation }) : null,
    h('p', { class: 'hint', text: 'Browser recognition and browser voices are separate options: they use your browser vendor’s service and are not private or offline.' }),
    h('h3', { text: 'Spoken replies' }), h('p', { class: 'hint', text: 'Off by default. When on, amounts and party names may be read aloud for people nearby to hear.' }),
    field('Read replies aloud', select([['off', 'Off (default)'], ['browser', 'Browser voice'], ...(tts.available && state.voice && voices.some(v => v.id === state.voice) ? [['hosted', `Hosted voice (${tts.active.label})`]] : [])], state.speechMode, v => { state.speechMode = v; session.setSpeechMode(v, state.voice, tts.activeId); render(); }, { 'data-testid': 'speech-mode' })),
    voices.length ? h('div', {}, field('Hosted voice', select([['', 'Choose a voice…'], ...voices.map(v => [v.id, `${v.label}${v.sample ? ' (example available offline)' : ''}`])], state.voice && voices.some(v => v.id === state.voice) ? state.voice : '', v => { state.voice = v; session.stopSample(); render(); }, { 'data-testid': 'voice-select' })),
      h('p', { class: 'hint', text: 'Listen to the example sentence first. It contains made-up data and is not a record; playing it never saves anything.' }),
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'button outline', 'data-testid': 'voice-sample', disabled: !chosen?.sample, onclick: async () => { try { await session.playSample(chosen); state.auditioned.add(chosen.id); state.voiceNote = 'Example played. You can now choose this voice.'; } catch (e) { state.voiceNote = e.message; } render(); }, text: 'Listen to example' }),
        h('button', { type: 'button', class: 'button primary', 'data-testid': 'voice-choose', disabled: !chosen || !state.auditioned.has(chosen.id), onclick: () => { saveVoicePref(localStorage, tts.activeId, chosen.id); state.voice = chosen.id; state.voiceNote = 'Voice chosen. Spoken replies stay off until you switch them on above.'; session.setSpeechMode(state.speechMode, chosen.id, tts.activeId); render(); }, text: 'Use this voice' })),
      chosen && !chosen.sample ? h('p', { class: 'hint', text: 'No bundled example for this voice. A live audition would use the provider and may cost credits; it is not offered here.' }) : null,
      h('p', { 'data-testid': 'voice-note', role: 'status', text: state.voiceNote }))
      : h('p', { class: 'hint', text: tts.available ? 'No hosted voices for this language.' : 'Hosted spoken replies are not available until a TTS provider is configured on the server. The app works without it.' }));
}

// ------------------------------------------------------------------ boot
async function init() {
  if (testMode) { const b = $('db-banner'); b.hidden = false; b.textContent = `Test database “${dbName}” (not your real book).`; }
  try { state.book = new BusinessBook(await openBusinessStore({ name: dbName })); state.view = await state.book.view(); }
  catch (error) { clear($('app')).append(h('section', { class: 'card' }, h('h2', { text: 'The business book could not be opened' }), h('p', { class: 'field-error', text: `${error.message} Nothing was changed or reset. Nothing can be saved until this is fixed.` }))); return; }
  session = new SpeechSession({
    language: state.language,
    onTranscript: (text) => { state.transcript = text; processUtterance(text, 'voice'); },
    onInterim: () => {}, onState: () => { if (state.tab === 'entry') refreshVoice(); },
    onError: (code, message) => {
      if (code === 'provider-changed') { // the server switched provider: voice choice and spoken replies belonged to the old one
        state.speechMode = session.speechMode; state.voice = loadVoicePref(localStorage, session.tts.activeId, session.tts.voices); state.voiceNote = '';
        if (state.tab === 'settings') render();
      }
      announce(message); refreshVoice(); const n = $('app')?.querySelector('[data-testid="voice-state"]'); if (n) n.textContent = message; },
  });
  await session.init();
  state.voice = loadVoicePref(localStorage, session.tts.activeId, session.tts.voices);
  const options = session.inputOptions();
  state.inputMode = options.find(o => o.id === 'hosted' && o.available) ? 'hosted' : 'browser';
  render();
}
window.addEventListener('pagehide', () => { session?.destroy(); scanAbort?.abort(); });
init();
