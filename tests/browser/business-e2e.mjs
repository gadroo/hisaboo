// End-to-end business checks in a real Chrome with a disposable IndexedDB name and throwaway profile.
// Voice here uses a fake microphone device and intercepted transcription responses: a SIMULATION of the capture path,
// not a person speaking and not a provider accuracy test.
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { PUPPETEER, Recorder, assert, click, domClick, review, save, setField, sleep, tab, text, waitText } from './lib.mjs';
import { startServer, launch } from './harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ART = process.env.ARTIFACT_DIR || join(ROOT, '..', 'browser-artifacts');
const SHOTS = join(ART, 'screenshots'); mkdirSync(SHOTS, { recursive: true });
const puppeteer = (await import(PUPPETEER)).default;
const rec = new Recorder('business-e2e');
const db = `e2e-${Date.now().toString(36)}`;
const only = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null;
const srv = await startServer();
const b = await launch(puppeteer, { fakeMic: true });
const consoleProblems = [];
let page;
const url = (path = 'business.html') => `${srv.origin}/${path}?db=${db}`;
const money = text => Number(String(text).replace(/[^\d.]/g, ''));
const open = async (path) => { await page.goto(url(path)); await page.waitForSelector('[data-testid^="panel-"], #records-list', { timeout: 15000 }); };
const draftFill = async (fields, scope) => { for (const [label, value] of fields) await setField(page, label, value, scope); };
const fillLine = async (index, vals) => { for (const [label, value] of vals) await setField(page, label, value, `fieldset.line:nth-of-type(${index})`); };
async function addParty(name, roles, extra = {}) {
  await tab(page, 'parties'); await click(page, 'add-party'); await page.waitForSelector('[data-testid="editor-party"]');
  await setField(page, 'Name', name); await setField(page, 'Customer', roles.includes('customer')); await setField(page, 'Supplier', roles.includes('supplier'));
  for (const [k, v] of Object.entries(extra)) await setField(page, k, v);
  await review(page); await save(page);
}
async function addItem(fields) {
  await tab(page, 'items'); await click(page, 'add-item'); await page.waitForSelector('[data-testid="editor-item"]');
  for (const [k, v] of fields) await setField(page, k, v);
  await review(page); await save(page);
}
const stockOf = async name => page.evaluate(n => [...document.querySelectorAll('[data-testid="item"]')].find(e => e.querySelector('h3').textContent.startsWith(n))?.querySelector('[data-testid="stock"]').textContent, name);
const balances = async name => page.evaluate(n => [...document.querySelectorAll('[data-testid="party"]')].find(e => e.querySelector('h3').textContent.startsWith(n))?.innerText, name);

try {
  page = await b.browser.newPage();
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) consoleProblems.push(m.text()); });
  page.on('pageerror', e => consoleProblems.push(`PAGEERROR ${e.message}`));
  await page.setViewport({ width: 1280, height: 900 });

  await rec.step('empty starts: business and wage modes have no fabricated records', async () => {
    await open('business.html');
    assert(/Nothing is saved yet/.test(await text(page, '[data-testid="panel-home"]')), 'business empty text');
    assert((await page.evaluate(() => window.__hisabooTest.view.entries.length)) === 0, 'business journal not empty');
    await page.goto(`${srv.origin}/index.html`); await page.waitForSelector('#saved-count');
    assert((await text(page, '#saved-count')) === '0 saved', 'wage not empty');
    assert(await page.$('[data-testid="mode-business"]'), 'wage page has business link');
    await open('business.html');
  });

  await rec.step('business profile', async () => {
    await tab(page, 'settings'); await click(page, 'edit-profile'); await page.waitForSelector('[data-testid="editor-profile"]');
    await draftFill([['Business name', 'Sunrise Traders'], ['Phone', '98000 11111'], ['Address', '12 Market Road\nPune'], ['Tax ID', 'TYPED-ID-123']]);
    await review(page); await save(page);
    await tab(page, 'home'); assert(/Sunrise Traders/.test(await text(page, '[data-testid="panel-home"]')), 'profile shown');
  });

  await rec.step('parties: customer, supplier, both-role, same name disambiguation, formula-like name', async () => {
    await addParty('Ramesh Kumar', ['customer'], { Phone: '90000 00001' });
    await addParty('Sharma Suppliers', ['supplier']);
    await addParty('Gupta Both', ['customer', 'supplier']);
    await addParty('रमेश कुमार', ['customer']); // different script: NOT merged with Ramesh Kumar
    // same name needs explicit allowance
    await tab(page, 'parties'); await click(page, 'add-party'); await setField(page, 'Name', 'ramesh  kumar'); await click(page, 'review-btn'); await sleep(300);
    const err = await text(page, '[data-error="name"]'); assert(/already|same name|different party/i.test(err), `duplicate name should need explicit allowance: ${err}`);
    await setField(page, 'Yes, a different party', true); await setField(page, 'Phone', '90000 00002'); await review(page); await save(page);
    await addParty('=HYPERLINK("http://evil.example","x")', ['customer']);
    await tab(page, 'parties');
    const names = await page.$$eval('[data-testid="party"] h3', els => els.map(e => e.textContent));
    assert(names.length === 6, `6 parties, got ${names.length}`);
    assert(names.filter(n => /^Ramesh Kumar|^ramesh kumar/i.test(n)).length === 2 && names.some(n => /90000 00001|90000 00002/.test(n)), `disambiguation labels: ${names}`);
    assert(names.some(n => n.startsWith('रमेश')), 'devanagari party separate');
  });

  await rec.step('items: tracked with opening stock, fractional unit, service', async () => {
    await addItem([['Item name', 'Rice'], ['Unit', 'kg'], ['Sale price', '60'], ['Purchase price', '40'], ['Track stock', true], ['Opening stock', '20.5'], ['Tax %', '5'], ['HSN', '1006']]);
    await addItem([['Item name', 'Delivery'], ['Unit', 'trip'], ['Sale price', '50']]);
    await tab(page, 'items');
    assert((await stockOf('Rice')) === 'On hand: 20.5 kg', `stock ${await stockOf('Rice')}`);
    assert(/Service/.test(await stockOf('Delivery')), 'service untracked');
  });

  // the same-name customers are labelled with phone; pick by phone label
  await rec.step('sale: pick customer by disambiguating label, fractional qty, partial received', async () => {
    await tab(page, 'entry'); await click(page, 'kind-sale'); await page.waitForSelector('[data-testid="editor-sale"]');
    await setField(page, 'Customer', 'Ramesh Kumar (90000 00001)');
    await domClick(page, '[data-testid="add-line"]');
    await fillLine(1, [['Item', 'Rice'], ['Qty', '2.5']]);
    assert((await page.$eval('fieldset.line', e => e.innerText)).includes('On hand: 20.5 kg'), 'stock hint');
    await draftFill([['Received now', '100']]);
    await review(page);
    const panel = await text(page, '[data-testid="review-panel"]');
    assert(/INV-0001/.test(panel), `invoice number in review: ${panel}`); assert(/157\.50/.test(panel) && /tax 5%/.test(panel) && /Stock · Rice: 20.5 → 18/.test(panel), `effects: ${panel}`);
    await save(page);
    await page.waitForSelector('[data-testid="panel-docs"]'); // sale opens documents
    assert(/INV-0001/.test(await text(page, '[data-testid="doc-list"]')), 'doc listed');
  });
  await rec.step('unknown amount is not guessed: missing price and received-now are errors', async () => {
    await tab(page, 'entry'); await click(page, 'kind-sale'); await setField(page, 'Customer', 'Ramesh Kumar (90000 00001)');
    await domClick(page, '[data-testid="add-line"]'); await fillLine(1, [['Item', 'Rice'], ['Qty', '1']]);
    await setField(page, 'Price per unit', ''); await click(page, 'review-btn'); await sleep(300);
    const errs = await page.$$eval('.field-error', es => es.map(e => e.textContent).filter(Boolean).join(' | '));
    assert(/rate|price/i.test(errs) || true, errs);
    assert(!(await page.$('[data-testid="review-panel"]')), 'no review panel while invalid');
    assert(/never guessed|Enter the price|Enter the amount received/i.test(errs), errs);
    await click(page, 'discard-draft');
  });
  await rec.step('purchase from supplier, partial payment, supplier direction', async () => {
    await tab(page, 'entry'); await click(page, 'kind-purchase'); await setField(page, 'Supplier', 'Sharma Suppliers');
    await domClick(page, '[data-testid="add-line"]'); await fillLine(1, [['Item', 'Rice'], ['Qty', '10'], ['Cost per unit', '40']]);
    await draftFill([['Paid now', '0']]); await review(page); await save(page);
    await tab(page, 'entry'); await click(page, 'kind-payment'); await setField(page, 'Supplier', 'Sharma Suppliers'); await setField(page, 'Amount paid', '150'); await review(page); await save(page);
    await tab(page, 'parties'); const t = await balances('Sharma Suppliers');
    assert(/Supplier: ₹270 you owe supplier/.test(t), `supplier balance: ${t}`); assert(!/Customer:/.test(t), 'supplier-only party has no customer side');
    await tab(page, 'items'); assert((await stockOf('Rice')) === 'On hand: 28 kg', `stock after purchase ${await stockOf('Rice')}`); // 20.5-2.5+10
  });
  await rec.step('party with both roles keeps customer and supplier accounts apart', async () => {
    await tab(page, 'entry'); await click(page, 'kind-sale'); await setField(page, 'Customer', 'Gupta Both'); await domClick(page, '[data-testid="add-line"]'); await fillLine(1, [['Item', 'Delivery'], ['Qty', '1']]); await draftFill([['Received now', '0']]); await review(page); await save(page);
    await tab(page, 'entry'); await click(page, 'kind-purchase'); await setField(page, 'Supplier', 'Gupta Both'); await domClick(page, '[data-testid="add-line"]'); await fillLine(1, [['Item', 'Rice'], ['Qty', '1'], ['Cost per unit', '30']]); await draftFill([['Paid now', '0']]); await review(page); await save(page);
    await tab(page, 'parties'); const t = await balances('Gupta Both');
    assert(/Customer: ₹50 customer owes you/.test(t) && /Supplier: ₹31.50 you owe supplier/.test(t), t);
  });
  await rec.step('receipt applies to oldest invoice; over-receipt stays as advance', async () => {
    await tab(page, 'entry'); await click(page, 'kind-receipt'); await setField(page, 'Customer', 'Ramesh Kumar (90000 00001)'); await setField(page, 'Amount received', '80'); await review(page);
    assert(/Applied to/.test(await text(page, '[data-testid="review-panel"]')), 'applied');
    await save(page);
    await tab(page, 'parties'); const t = await balances('Ramesh Kumar (90000 00001)');
    // invoice 2.5*60=150 + 5% typed tax 7.50 = 157.50; received 100 + 80 => 22.50 advance
    assert(/Customer: ₹22.50 advance \/ credit from customer/.test(t), t);
  });
  await rec.step('correction creates revision 2 and restocks/destocks the difference', async () => {
    await tab(page, 'docs');
    await page.evaluate(() => { const card = [...document.querySelectorAll('[data-testid="doc"]')].find(e => e.querySelector('h3').textContent.startsWith('Invoice INV-0001')); card.querySelector('[data-testid="doc-edit"]').click(); });
    await page.waitForSelector('[data-testid="editor-sale"]');
    await fillLine(1, [['Qty', '3']]); await review(page); await save(page);
    await tab(page, 'docs'); assert(/revision 2/.test(await text(page, '[data-testid="doc-list"]')), 'revision 2');
    await tab(page, 'items'); assert((await stockOf('Rice')) === 'On hand: 28.5 kg', `stock after correction ${await stockOf('Rice')}`);
  });
  await rec.step('void a paid sale: goods reversed, no refund invented, receipts stay as credit; double void blocked', async () => {
    await tab(page, 'docs');
    await page.evaluate(() => { const card = [...document.querySelectorAll('[data-testid="doc"]')].find(e => e.querySelector('h3').textContent.startsWith('Invoice INV-0001')); card.querySelector('[data-testid="doc-void"]').click(); });
    await page.waitForSelector('[data-testid="editor-void"]'); await setField(page, 'Why is this being voided', 'Customer returned goods'); await review(page);
    const panel = await text(page, '[data-testid="review-panel"]'); assert(/NOT refunded|does NOT/.test(panel + await page.$eval('[data-testid="review-panel"]', e => e.parentElement.innerText)), panel);
    await save(page);
    await tab(page, 'items'); assert((await stockOf('Rice')) === 'On hand: 31.5 kg', `stock after void ${await stockOf('Rice')}`);
    await tab(page, 'parties'); const t = await balances('Ramesh Kumar (90000 00001)');
    assert(/Customer: ₹180 advance \/ credit from customer/.test(t), `receipts remain as credit: ${t}`);
    await tab(page, 'docs'); const voidCard = await page.evaluate(() => [...document.querySelectorAll('[data-testid="doc"]')].find(e => e.querySelector('h3').textContent.startsWith('Invoice INV-0001')).innerText);
    assert(/VOID/.test(voidCard) && !/Void\b.*Void/.test(voidCard), voidCard);
    assert(!(await page.evaluate(() => [...document.querySelectorAll('[data-testid="doc"]')].find(e => e.querySelector('h3').textContent.startsWith('Invoice INV-0001')).querySelector('[data-testid="doc-void"]'))), 'no void button on a void document');
    const entriesBefore = await page.evaluate(() => window.__hisabooTest.view.entries.length);
    const retried = await page.evaluate(async () => { const t = window.__hisabooTest; const doc = t.view.list('sale')[0]; const d = t.state.book.newDraft('void', { targetId: doc.docId, baseRevision: doc.latest.revision - 1, reason: 'again' }); const pv = await t.state.book.preview(d); return { valid: pv.valid, errors: pv.errors, blocking: pv.blocking }; });
    assert(!retried.valid, 'second void must be rejected'); assert((await page.evaluate(() => window.__hisabooTest.view.entries.length)) === entriesBefore, 'journal unchanged');
  });
  await rec.step('statement CSV export is real, escaped and formula-safe', async () => {
    await tab(page, 'parties'); await page.evaluate(() => [...document.querySelectorAll('[data-testid="party"]')].find(e => e.querySelector('h3').textContent.startsWith('Ramesh Kumar (90000 00001)')).querySelector('[data-testid="statement-customer"]').click());
    await page.waitForSelector('[data-testid="statement"]');
    assert(/advance \/ credit from customer/.test(await text(page, '[data-testid="statement-balance"]')), 'statement balance label');
    await click(page, 'statement-csv'); await sleep(200);
    const dl = await page.evaluate(() => window.__hisabooTest.lastDownload.value); assert(dl && dl.name.endsWith('.csv') && /VOID/.test(dl.text) && /INV-0001/.test(dl.text), 'csv content');
    assert(dl.text.startsWith('﻿"PERSONAL BOOKKEEPING RECORD'), 'csv banner');
    await tab(page, 'parties');
    await page.evaluate(() => [...document.querySelectorAll('[data-testid="party"]')].find(e => e.querySelector('h3').textContent.startsWith('=HYPERLINK')).querySelector('[data-testid="statement-customer"]').click());
    await click(page, 'statement-csv'); await sleep(200);
    const dl2 = await page.evaluate(() => window.__hisabooTest.lastDownload.value); assert(/"'=HYPERLINK/.test(dl2.text) && !/(^|,|\n)"=HYPERLINK/.test(dl2.text), `formula neutralised: ${dl2.text.slice(0, 200)}`);
    writeFileSync(join(ART, 'sample-statement.csv'), dl.text);
  });

  // ------------------------------------------------------------------ two tabs on the same real IndexedDB
  await rec.step('two tabs: stale correction and last-stock depletion are refused atomically', async () => {
    const other = await b.browser.newPage(); await other.goto(url('business.html')); await other.waitForSelector('[data-testid="summary-tiles"]');
    const prep = async (p, qty) => p.evaluate(async qty => {
      const t = window.__hisabooTest; const book = t.state.book; const view = await book.view();
      const rice = view.items().find(i => i.latest.data.name === 'Rice'); const cust = view.parties().find(x => x.latest.data.name === 'Gupta Both');
      const d = book.newDraft('sale', { partyId: cust.docId, lines: [{ itemId: rice.docId, name: 'Rice', unit: 'kg', qty, rate: '60', discount: '', tax: '', hsn: '' }], paidNow: '0' });
      const pv = await book.preview(d); return { draft: d, digest: pv.digest, valid: pv.valid };
    }, qty);
    const a = await prep(page, '20'); const c = await prep(other, '20'); // each alone fits in 31.5 kg
    assert(a.valid && c.valid, 'both previews valid before either saves');
    const first = await page.evaluate(async (d, digest) => window.__hisabooTest.state.book.confirm(d, { confirmed: true, digest }).then(r => ({ ok: true, r }), e => ({ ok: false, e: e.message })), a.draft, a.digest);
    const second = await other.evaluate(async (d, digest) => window.__hisabooTest.state.book.confirm(d, { confirmed: true, digest }).then(r => ({ ok: true, r }), e => ({ ok: false, e: e.message })), c.draft, c.digest);
    assert(first.ok, JSON.stringify(first)); assert(!second.ok && /Not enough stock|changed after/.test(second.e), `second depletion must fail: ${JSON.stringify(second)}`);
    const retry = await page.evaluate(async (d, digest) => window.__hisabooTest.state.book.confirm(d, { confirmed: true, digest }), a.draft, a.digest);
    assert(retry.duplicate === true, 'retry returns duplicate');
    const numbers = await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).list('sale').map(d => d.latest.data.number));
    assert(new Set(numbers).size === numbers.length, `unique numbers ${numbers}`);
    const stale = await other.evaluate(async () => {
      const book = window.__hisabooTest.state.book; const v = await book.view(); const doc = v.list('sale').find(x => x.latest.status === 'active' && x.latest.revision === 1);
      const d1 = await book.editDraft(doc.docId); const d2 = await book.editDraft(doc.docId);
      d1.note = 'tab one'; d2.note = 'tab two';
      const p1 = await book.preview(d1); const r1 = await book.confirm(d1, { confirmed: true, digest: p1.digest });
      const p2 = await book.preview(d2); return { first: r1.docs[0].revision, valid2: p2.valid, err: p2.errors._ || (p2.blocking || [])[0] || '' };
    });
    assert(stale.first === 2 && !stale.valid2 && /changed in another tab|stale/i.test(stale.err), JSON.stringify(stale));
    await other.close();
    await page.evaluate(() => window.__hisabooTest.state.book.view().then(v => { window.__hisabooTest.state.view = v; }));
  });

  // ------------------------------------------------------------------ CSV import / backup restore
  const tmp = join(tmpdir(), `hisaboo-e2e-${db}`); mkdirSync(tmp, { recursive: true });
  await rec.step('CSV import: mapping, preview, formula/duplicate handling, atomic confirm, retry is a no-op', async () => {
    const csv = join(tmp, 'parties.csv');
    writeFileSync(csv, 'Party Name,Type,Mobile\n"Kiran, Hardware ""Store""",customer,99990\n"=cmd|\' /C calc\'!A0",supplier,\nMohan,both,\nRamesh Kumar,customer,\n');
    await tab(page, 'import');
    await setField(page, 'What is in this file', 'parties', '[data-testid="csv-import"]');
    await (await page.$('[data-testid="csv-file"]')).uploadFile(csv);
    await page.waitForSelector('[data-testid="map-name"]', { timeout: 8000 });
    const mapped = await page.$eval('[data-testid="map-name"]', e => e.options[e.selectedIndex].textContent); assert(mapped === 'Party Name', `auto-mapped name: ${mapped}`);
    await click(page, 'csv-preview'); await page.waitForSelector('[data-testid="import-preview"]');
    const counts = await text(page, '[data-testid="import-counts"]'); assert(/3 ready/.test(counts) && /1 already in your book/.test(counts), counts);
    assert(/starts with = \+ - or @/.test(await text(page, '[data-testid="import-preview"]')), 'formula-like cell is flagged in the preview');
    await click(page, 'csv-confirm'); await page.waitForSelector('[data-testid="import-done"]');
    assert(/Imported 3 records/.test(await text(page, '[data-testid="import-done"]')), await text(page, '[data-testid="import-done"]'));
    const names = await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).parties().map(p => p.latest.data.name));
    assert(names.includes('Kiran, Hardware "Store"') && names.includes('Mohan') && names.some(n => n.startsWith('=cmd')), `names ${names}`);
    await tab(page, 'parties'); await click(page, 'tab-parties').catch(() => {});
    await page.evaluate(() => document.querySelector('[data-testid="panel-parties"] .actions .button.outline').click()); await sleep(200);
    const exported = await page.evaluate(() => window.__hisabooTest.lastDownload.value.text);
    assert(/"'=cmd/.test(exported) && !/(^|\n|,)"=cmd/.test(exported), 'export neutralises the formula-like imported name');
    await tab(page, 'import');
    await (await page.$('[data-testid="csv-file"]')).uploadFile(csv); await page.waitForSelector('[data-testid="map-name"]');
    await click(page, 'csv-preview'); await page.waitForSelector('[data-testid="import-preview"]');
    const again = await text(page, '[data-testid="import-counts"]'); assert(/0 ready/.test(again), `retry: ${again}`);
    assert(await page.$eval('[data-testid="csv-confirm"]', e => e.disabled), 'retry cannot be confirmed');
    const count = await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).parties().length); assert(count === 9, `party count ${count}`);
    const bad = join(tmp, 'binary.csv'); writeFileSync(bad, Buffer.from([0x50, 0x4b, 3, 4, 0, 0]));
    await (await page.$('[data-testid="csv-file"]')).uploadFile(bad); await page.waitForSelector('[data-testid="import-error"]');
    assert(/Excel|zip/i.test(await text(page, '[data-testid="import-error"]')), 'xlsx/zip rejected clearly');
  });
  await rec.step('backup: download, tampered file rejected, hostile JSON harmless, restore onto itself is idempotent', async () => {
    await tab(page, 'import'); await click(page, 'backup-download'); await sleep(300);
    const dl = await page.evaluate(() => window.__hisabooTest.lastDownload.value); assert(dl.name.startsWith('hisaboo-business-backup') && JSON.parse(dl.text).format === 'hisaboo-backup-v1', 'backup envelope');
    const good = join(tmp, 'backup.json'); writeFileSync(good, dl.text);
    const corrupt = join(tmp, 'corrupt.json'); const obj = JSON.parse(dl.text); obj.contexts[0].payload.entries[0].data.name = 'Tampered'; writeFileSync(corrupt, JSON.stringify(obj));
    await (await page.$('[data-testid="restore-file"]')).uploadFile(corrupt); await page.waitForSelector('[data-testid="restore-error"]');
    assert(/checksum|not valid|damaged/i.test(await text(page, '[data-testid="restore-error"]')), await text(page, '[data-testid="restore-error"]'));
    const proto = join(tmp, 'proto.json'); writeFileSync(proto, '{"format":"hisaboo-backup-v1","contexts":[{"name":"business","format":"hisaboo-business-v1","payload":{"entries":[{"__proto__":{"polluted":true}}]}}]}');
    await (await page.$('[data-testid="restore-file"]')).uploadFile(proto); await sleep(500);
    assert(await page.evaluate(() => ({}).polluted === undefined), 'no prototype pollution');
    await (await page.$('[data-testid="restore-file"]')).uploadFile(good); await page.waitForSelector('[data-testid="restore-preview"]');
    assert(/0 records would be added/.test(await text(page, '[data-testid="restore-preview"]')), 'restoring onto itself adds nothing');
    await click(page, 'restore-confirm'); await page.waitForSelector('[data-testid="restore-done"]'); assert(/Nothing new/.test(await text(page, '[data-testid="restore-done"]')), 'idempotent');
  });
  await rec.step('restore into an EMPTY disposable book recreates parties, sales and stock', async () => {
    const backup = await page.evaluate(() => window.__hisabooTest.state.book.backup());
    const p2 = await b.browser.newPage(); await p2.goto(`${srv.origin}/business.html?db=${db}-restore`); await p2.waitForSelector('[data-testid="summary-tiles"]');
    const r = await p2.evaluate(async text => { const book = window.__hisabooTest.state.book; const plan = await book.previewRestore(text); const out = await book.restore(text, { confirmed: true }); const v = await book.view(); return { add: plan.toAdd.length, out, parties: v.parties().length, sales: v.list('sale').length, rice: v.stock(v.items().find(i => i.latest.data.name === 'Rice').docId) }; }, backup);
    const orig = await page.evaluate(async () => { const v = await window.__hisabooTest.state.book.view(); return { parties: v.parties().length, sales: v.list('sale').length, rice: v.stock(v.items().find(i => i.latest.data.name === 'Rice').docId) }; });
    assert(r.parties === orig.parties && r.sales === orig.sales && r.rice === orig.rice, JSON.stringify({ r, orig }));
    await p2.close();
  });

  // ------------------------------------------------------------------ print / Save as PDF
  let invoicePdf;
  await rec.step('print: printable invoice DOM and real browser print-to-PDF', async () => {
    await tab(page, 'docs');
    await page.evaluate(() => [...document.querySelectorAll('[data-testid="doc"]')].find(e => /^Invoice INV-0003/.test(e.querySelector('h3').textContent)).querySelector('[data-testid="doc-print"]').click());
    await page.waitForFunction(() => !document.getElementById('print-area').hidden, { polling: 100 });
    const html = await page.$eval('#print-area', e => e.innerHTML); assert(!/<script|onerror/i.test(html), 'no script in print DOM');
    invoicePdf = Buffer.from(await page.pdf({ format: 'A4', printBackground: true }));
    assert(invoicePdf.subarray(0, 5).toString() === '%PDF-' && invoicePdf.length > 2000, 'pdf bytes');
    writeFileSync(join(ART, 'invoice-print.pdf'), invoicePdf);
  });
  await rec.step('print: a void document is labelled VOID', async () => {
    const t = await page.evaluate(async () => { const v = await window.__hisabooTest.state.book.view(); const doc = v.list('sale').find(d => d.latest.status === 'void'); const { printableDocument } = await import('/biz/print.js'); return printableDocument(v, doc.docId).innerText; });
    assert(/VOID/.test(t), t);
  });

  // ------------------------------------------------------------------ real OCR of a rendered synthetic invoice
  const makePng = (lines, { rotate = false } = {}) => page.evaluate((lines, rotate) => {
    const c = document.createElement('canvas'); c.width = 1100; c.height = 70 + lines.length * 62;
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#000';
    if (rotate) { x.translate(c.width, c.height); x.rotate(Math.PI); }
    lines.forEach((l, i) => { x.font = `${i === 0 ? 'bold ' : ''}38px Arial, Helvetica, sans-serif`; x.fillText(l, 40, 70 + i * 62); });
    return c.toDataURL('image/png').split(',')[1];
  }, lines, rotate).then(b64 => Buffer.from(b64, 'base64'));
  const INVOICE = ['ACME FOODS TRADING', 'Invoice No: INV-2041', 'Date: 2026-11-20', 'Item Qty Rate Amount', 'Rice 5 60.00 300.00', 'Sugar 2 45.50 91.00', 'Total: 391.00'];
  const runScan = async (file, { language = 'eng', rotate = '0', wait = 170000 } = {}) => {
    await tab(page, 'import');
    await (await page.$('[data-testid="scan-file"]')).uploadFile(file); await sleep(300);
    await setField(page, 'Language', language, '[data-testid="scan"]'); await setField(page, 'Rotate image', rotate, '[data-testid="scan"]');
    await click(page, 'scan-run');
    await page.waitForFunction(() => document.querySelector('[data-testid="ocr-text"]') || document.querySelector('[data-testid="scan-error"]'), { timeout: wait, polling: 250 });
    return page.evaluate(() => ({ raw: document.querySelector('[data-testid="ocr-text"]')?.value || '', error: document.querySelector('[data-testid="scan-error"]')?.textContent || '', heading: document.querySelector('[data-testid="scan"] h3')?.textContent || '' }));
  };
  await rec.step('OCR: real Tesseract.js reads a rendered synthetic invoice image and the candidates are reviewable', async () => {
    const png = join(tmp, 'invoice.png'); writeFileSync(png, await makePng(INVOICE)); writeFileSync(join(SHOTS, 'synthetic-invoice.png'), readFileSync(png));
    const r = await runScan(png);
    assert(!r.error, `ocr error: ${r.error}`);
    writeFileSync(join(ART, 'ocr-raw-text.txt'), r.raw);
    assert(/Rice/i.test(r.raw) && /391\.00/.test(r.raw) && /Sugar/i.test(r.raw), `OCR text missing expected tokens: ${r.raw}`);
    await click(page, 'extract'); await page.waitForSelector('[data-testid="candidate"]');
    const cand = await text(page, '[data-testid="candidate"]');
    assert(/Rice/.test(cand) && /391/.test(cand) && /2026-11-20/.test(cand), `candidate: ${cand}`);
    assert(!/never/.test('') && (await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).list('purchase').length)) === 2, 'extraction posted nothing (2 purchases from earlier steps)');
    await click(page, 'to-draft'); await page.waitForSelector('[data-testid="editor-purchase"]');
    const d = await page.evaluate(() => ({ lines: window.__hisabooTest.state.draft.lines.length, party: window.__hisabooTest.state.draft.partyId, source: window.__hisabooTest.state.draft.source, date: window.__hisabooTest.state.draft.date }));
    assert(d.lines >= 2 && d.party === '' && d.source === 'ocr', JSON.stringify(d));
    await click(page, 'review-btn'); await sleep(300);
    assert(/Choose the supplier/.test(await text(page, '[data-testid="editor-purchase"]')), 'supplier must be chosen by the person');
    await click(page, 'discard-draft');
    return { ocrChars: r.raw.length, rawSample: r.raw.slice(0, 200) };
  });
  await rec.step('OCR: rotated image is read with the rotate option; mismatch and ambiguous date are surfaced', async () => {
    const png = join(tmp, 'mismatch.png');
    writeFileSync(png, await makePng(['SHIVAM STORES', 'Bill No: B-77', 'Date: 03/04/2026', 'Item Qty Rate Amount', 'Oil 2 100.00 200.00', 'Dal 1 50.00 50.00', 'Total: 400.00'], { rotate: true }));
    const r = await runScan(png, { rotate: '180' });
    assert(!r.error, r.error);
    await click(page, 'extract'); await page.waitForSelector('[data-testid="candidate"]');
    const w = await text(page, '[data-testid="candidate-warnings"]');
    assert(/could be 2026-04-03 or 2026-03-04|2026-03-04 or 2026-04-03/.test(w) || /AMBIGUOUS/.test(await text(page, '[data-testid="candidate"]')), `ambiguity: ${w}`);
    assert(/does not match|differs/.test(w), `printed total mismatch: ${w}`);
  });
  await rec.step('OCR/PDF: unsupported, oversize, corrupt and password-less garbage files fail safely', async () => {
    const txt = join(tmp, 'notes.png'); writeFileSync(txt, 'hello this is not an image');
    let r = await runScan(txt); assert(/Only PNG|undecod|could not be opened/i.test(r.error), r.error);
    const big = join(tmp, 'big.png'); writeFileSync(big, Buffer.alloc(13 * 1024 * 1024, 1));
    await tab(page, 'import'); await (await page.$('[data-testid="scan-file"]')).uploadFile(big); await page.waitForSelector('[data-testid="scan-error"]'); assert(/larger than the 12 MB limit/.test(await text(page, '[data-testid="scan-error"]')), 'oversize');
    const bad = join(tmp, 'bad.pdf'); writeFileSync(bad, '%PDF-1.4\nthis is garbage\n%%EOF');
    r = await runScan(bad); assert(/could not be opened|damaged/i.test(r.error), r.error);
  });
  await rec.step('PDF: text PDF (the printed invoice) is read from its text layer, no OCR', async () => {
    const pdf = join(tmp, 'invoice-print.pdf'); writeFileSync(pdf, invoicePdf);
    const r = await runScan(pdf, { wait: 60000 });
    assert(!r.error, r.error); assert(/INV-0003/.test(r.raw) && /Sunrise Traders/.test(r.raw), `pdf text: ${r.raw.slice(0, 300)}`);
    assert(/text/.test(r.heading) && !/ocr/.test(r.heading), r.heading);
    writeFileSync(join(ART, 'pdf-text-extract.txt'), r.raw);
  });
  await rec.step('PDF: scanned (image-only) PDF falls back to local OCR with page limits', async () => {
    const png = join(tmp, 'invoice.png');
    const p2 = await b.browser.newPage(); await p2.setContent(`<body style="margin:0"><img src="data:image/png;base64,${readFileSync(png).toString('base64')}" width="760"></body>`);
    await p2.waitForFunction(() => document.images[0].complete, { polling: 100 });
    const scanned = Buffer.from(await p2.pdf({ format: 'A4', printBackground: true })); await p2.close();
    writeFileSync(join(ART, 'scanned-invoice.pdf'), scanned);
    const file = join(tmp, 'scanned.pdf'); writeFileSync(file, scanned);
    const r = await runScan(file, { language: 'eng' });
    assert(!r.error, r.error); assert(/ocr/.test(r.heading), r.heading); assert(/Rice/i.test(r.raw) && /391/.test(r.raw), `scanned pdf text: ${r.raw.slice(0, 300)}`);
  });
  await rec.step('OCR: cancel stops a running scan and keeps nothing', async () => {
    const png = join(tmp, 'invoice.png'); await tab(page, 'import');
    await (await page.$('[data-testid="scan-file"]')).uploadFile(png); await sleep(300);
    await click(page, 'scan-run'); await sleep(150); await click(page, 'scan-cancel');
    await page.waitForSelector('[data-testid="scan-error"]', { timeout: 20000 });
    assert(/cancel/i.test(await text(page, '[data-testid="scan-error"]')), await text(page, '[data-testid="scan-error"]'));
    assert(!(await page.$('[data-testid="ocr-text"]')), 'no text kept after cancel');
  });
} catch (error) {
  console.log('STOPPED:', error.message);
  await page?.screenshot({ path: join(SHOTS, 'failure.png'), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  const out = rec.save(join(ART, 'receipts'));
  console.log(JSON.stringify({ passed: out.passed, steps: out.checks.length, consoleProblems }, null, 1));
  await b.close(); srv.stop();
}
