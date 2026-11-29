// Real-browser checks for the second fix pass (provider binding, shared voice preference, restore numbering, repeated
// import rows, two-tab import confirmation). Real pages, real IndexedDB, real HTTP to the real run.py server.
// SIMULATION NOTICE: the microphone is Chrome's fake device. Transcribe requests that would reach a provider are answered
// inside the page (request interception) with a canned transcript; the server holds DUMMY keys and the provider-mismatch
// guard fires before any upstream call, so nothing here contacts OpenAI or Sarvam. Not a person speaking.
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { PUPPETEER, Recorder, assert, click, setField, sleep, tab, text, waitText } from './lib.mjs';
import { startServer, launch } from './harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ART = process.env.ARTIFACT_DIR || join(ROOT, '..', 'browser-artifacts');
const SCRATCH = join(ROOT, '..', 'checks', 'provider-binding-fixtures'); mkdirSync(SCRATCH, { recursive: true });
const puppeteer = (await import(PUPPETEER)).default;
const rec = new Recorder('provider-binding');
const db = `pb-${Date.now().toString(36)}`;
const SARVAM = 'dummy-sarvam-key-0000'; const OPENAI = 'sk-dummy-openai-0000000000';
const LEGACY = 'hisaboo-hosted-voice-v1'; const APARNA = 'bulbul:v4-flash/aparna_hi_customer';
const env = (stt, tts) => ({ SARVAM_API_KEY: SARVAM, OPENAI_API_KEY: OPENAI, HISABOO_STT_PROVIDER: stt, HISABOO_TTS_PROVIDER: tts });
let srv = await startServer({ extraEnv: env('sarvam', 'sarvam') });
const port = srv.port;
const swap = async (stt, tts) => { await srv.stop(); srv = await startServer({ port, extraEnv: env(stt, tts) }); };
const profile = mkdtempSync(join(tmpdir(), 'hisaboo-e2e-pb-'));
const b = await launch(puppeteer, { fakeMic: true, profile, keepProfile: true });
const problems = []; const wire = { wage: null, biz: null };
const reqs = { wage: [], biz: [] }; const intercept = { transcribe: false };
const origin = () => srv.origin;
const track = async (name, page) => {
  page.on('console', m => { if (m.type() === 'error' && !/status of 409|status of 4\d\d/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
  page.on('pageerror', e => problems.push(`${name} PAGEERROR ${e.message}`));
  await page.setRequestInterception(true);
  page.on('request', r => {
    const u = r.url();
    if (/\/api\/voice\/(transcribe|synthesize)/.test(u)) reqs[name].push({ url: u, body: r.postData() || '' });
    if (/\/api\/voice\/transcribe/.test(u) && intercept.transcribe) r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ transcript: 'Ramesh ke yahan teen din kaam kiya, saat sau roz.', language: 'hi-IN', model: 'simulated' }) });
    else r.continue();
  });
};
const qs = u => new URL(u).searchParams;
const provOf = r => (/synthesize/.test(r.url) ? JSON.parse(r.body).provider : qs(r.url).get('provider'));
const count = (name, kind) => reqs[name].filter(r => r.url.includes(kind)).length;
const lsKeys = page => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter(k => k.startsWith('hisaboo-hosted-voice')).map(k => [k, localStorage.getItem(k)])));
const sel = (page, id, value) => page.$eval(id, (e, v) => { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); }, value);
const ready = async (page, name) => {
  if (name === 'wage') await page.waitForFunction(() => document.querySelectorAll('#hosted-voice option').length > 1, { timeout: 10000 });
  else { await page.waitForSelector('[data-testid^="panel-"]', { timeout: 15000 }); await page.waitForFunction(() => window.__hisabooTest?.session?.status?.stt, { timeout: 8000 }); }
};
let wage; let biz;

try {
  await rec.step('P1 (sarvam/sarvam): a phase-1 legacy Sarvam voice is migrated once by the wage page; the business page reads the SAME scoped key', async () => {
    wage = await b.browser.newPage(); await track('wage', wage);
    await wage.evaluateOnNewDocument((k, v) => { if (!localStorage.getItem('__seeded')) { localStorage.setItem('__seeded', '1'); localStorage.setItem(k, v); } }, LEGACY, APARNA);
    await wage.goto(`${origin()}/index.html?db=${db}`); await ready(wage, 'wage');
    const keys = await lsKeys(wage);
    assert(keys[`${LEGACY}:sarvam`] === APARNA && !(LEGACY in keys), JSON.stringify(keys));
    assert((await wage.$eval('#hosted-voice', e => e.value)) === APARNA, 'wage page does not show the migrated voice');
    assert((await wage.$eval('#voice-output', e => e.value)) === 'off', 'spoken replies must default OFF');
    // audition-before-selection still holds for a voice that was not chosen before
    const other = await wage.$$eval('#hosted-voice option', os => os.map(o => o.value).find(v => v && !v.includes('aparna')));
    await sel(wage, '#hosted-voice', other);
    assert(await wage.$eval('#voice-choose', e => e.disabled), 'choose must stay disabled until the voice is auditioned');
    await sel(wage, '#hosted-voice', APARNA);
    biz = await b.browser.newPage(); await track('biz', biz);
    await biz.goto(`${origin()}/business.html?db=${db}`); await ready(biz, 'biz');
    await tab(biz, 'settings');
    assert((await biz.$eval('[data-testid="voice-select"]', e => e.value)) === APARNA, 'business page does not read the shared preference');
    assert((await biz.$eval('[data-testid="speech-mode"]', e => e.value)) === 'off', 'business replies must default OFF');
    const after = await lsKeys(biz); assert(JSON.stringify(after) === JSON.stringify(keys), `keys changed ${JSON.stringify(after)}`);
    return { keys: after };
  });

  await rec.step('P1: both pages opt in: hosted voice input (consent ticked for the shown provider) and spoken replies; nothing sent yet', async () => {
    await sel(wage, '#input-mode', 'hosted'); await wage.$eval('#voice-consent', e => e.click());
    assert(/Sarvam/.test(await wage.$eval('#voice-consent-label', e => e.textContent)), 'consent text names the provider');
    await sel(wage, '#voice-output', 'hosted');
    await tab(biz, 'settings'); await setField(biz, 'Read replies aloud', 'hosted', '[data-testid="voice-settings"]');
    await tab(biz, 'entry'); await biz.$eval('[data-testid="voice-consent"]', e => e.click());
    assert(count('wage', 'voice/') === 0 && count('biz', 'voice/') === 0, 'a request was made before anything was spoken or recorded');
  });

  await swap('sarvam', 'openai');
  await rec.step('P2 (server now sarvam STT + OPENAI TTS), pages still open: a spoken reply names its provider (sarvam), gets 409, is not retried; replies go OFF; no voice is assigned to OpenAI', async () => {
    // wage: a hosted transcript (answered in the page, provider=sarvam) produces a reply that is spoken
    intercept.transcribe = true;
    await wage.bringToFront(); await wage.$eval('#mic', e => e.click()); await waitText(wage, '#capture-state', /रिकॉर्ड|Live recording/i, 8000); await sleep(1500); await wage.$eval('#stop', e => e.click());
    await wage.waitForFunction(() => document.getElementById('voice-output').value === 'off', { timeout: 10000 });
    intercept.transcribe = false;
    const t = reqs.wage.filter(r => r.url.includes('transcribe')); assert(t.length === 1 && provOf(t[0]) === 'sarvam', JSON.stringify(t));
    const s = reqs.wage.filter(r => r.url.includes('synthesize')); assert(s.length === 1 && provOf(s[0]) === 'sarvam', `wage synth ${JSON.stringify(s)}`);
    assert(/different speech provider|Nothing was sent|कुछ भेजा नहीं/i.test(await wage.$eval('#status', e => e.textContent)), 'wage page did not say why replies went off');
    // business: a typed sentence, reply spoken with the voice chosen for sarvam
    await biz.bringToFront(); await tab(biz, 'entry');
    await biz.$eval('[data-testid="utterance"]', e => { e.value = 'sold 5 kg rice to Ramesh'; e.dispatchEvent(new Event('input', { bubbles: true })); }); await click(biz, 'use-typed');
    await biz.waitForFunction(() => window.__hisabooTest.session.speechMode === 'off', { timeout: 10000 });
    const bs = reqs.biz.filter(r => r.url.includes('synthesize')); assert(bs.length === 1 && provOf(bs[0]) === 'sarvam', `biz synth ${JSON.stringify(bs)}`);
    await sleep(500);
    assert(reqs.wage.filter(r => r.url.includes('synthesize')).length === 1 && reqs.biz.filter(r => r.url.includes('synthesize')).length === 1, 'a 409 was retried');
    const sess = await biz.evaluate(() => ({ tts: window.__hisabooTest.session.tts.activeId, mode: window.__hisabooTest.state.speechMode, voice: window.__hisabooTest.state.voice }));
    assert(sess.tts === 'openai' && sess.mode === 'off' && sess.voice === '', JSON.stringify(sess));
    assert(!Object.keys(await lsKeys(biz)).some(k => k.endsWith(':openai')), 'a Sarvam voice leaked onto OpenAI');
    assert((await wage.$eval('#voice-output', e => e.value)) === 'off', 'wage replies not off');
  });

  await rec.step('P2→P3: a recording stays open while the server switches STT to OpenAI; on stop the page sends provider=sarvam, gets 409, and does NOT retry or send the audio elsewhere; consent is withdrawn', async () => {
    // the wage page begins a hosted recording under its Sarvam consent and keeps it open while the server is switched
    await wage.bringToFront(); await wage.$eval('#mic', e => e.click()); await waitText(wage, '#capture-state', /रिकॉर्ड|Live recording/i, 8000);
    await sleep(1500);
    await swap('openai', 'openai'); // the operator switches provider while that recording is open
    const wBefore = count('wage', 'transcribe'); const bBefore = count('biz', 'transcribe');
    await wage.$eval('#stop', e => e.click());
    await wage.waitForFunction(() => !document.getElementById('voice-consent').checked, { timeout: 10000 });
    // the business page was loaded before the switch and still believes in Sarvam: it records and sends
    const draftBefore = await biz.evaluate(() => JSON.stringify(window.__hisabooTest.state.draft));
    await biz.bringToFront(); await tab(biz, 'entry'); await click(biz, 'voice-mic'); await waitText(biz, '[data-testid="voice-state"]', /recording/i, 8000);
    await sleep(1500); await click(biz, 'voice-stop');
    await biz.waitForFunction(() => !document.querySelector('[data-testid="voice-consent"]')?.checked && window.__hisabooTest.session.stt.activeId === 'openai', { timeout: 10000 });
    await sleep(800);
    for (const [name, before] of [['wage', wBefore], ['biz', bBefore]]) {
      const t = reqs[name].filter(r => r.url.includes('transcribe')).slice(before);
      assert(t.length === 1, `${name}: expected exactly one request, got ${t.length}`);
      assert(provOf(t[0]) === 'sarvam', `${name}: the recording named ${provOf(t[0])}, not the consented provider`);
      assert(reqs[name].every(r => !r.url.includes('provider=openai')), `${name}: audio was sent to the new provider`);
    }
    assert(/OpenAI/.test(await wage.$eval('#voice-consent-label', e => e.textContent)), 'consent text still names the old provider');
    assert(/OpenAI/.test(await wage.$eval('#input-mode', e => e.options[e.selectedIndex].textContent)), 'wage page was not refreshed to the new provider');
    const msg = await text(biz, '[data-testid="voice-state"]'); assert(/different speech provider|Nothing was sent/i.test(msg), msg);
    assert((await biz.evaluate(() => JSON.stringify(window.__hisabooTest.state.draft))) === draftBefore, 'the refused recording changed the draft');
  });

  await rec.step('P3: nothing is sent without a fresh tick; after ticking, the NEW provider id is sent (intercepted, never live)', async () => {
    const before = { w: count('wage', 'transcribe'), b: count('biz', 'transcribe') };
    await wage.$eval('#mic', e => e.click()); await sleep(300);
    await click(biz, 'voice-mic'); await sleep(300);
    assert(count('wage', 'transcribe') === before.w && count('biz', 'transcribe') === before.b, 'recorded without fresh consent');
    intercept.transcribe = true;
    await wage.$eval('#voice-consent', e => e.click()); await wage.$eval('#mic', e => e.click()); await waitText(wage, '#capture-state', /रिकॉर्ड|Live recording/i, 8000); await sleep(1500); await wage.$eval('#stop', e => e.click());
    await sleep(1200);
    const last = reqs.wage.filter(r => r.url.includes('transcribe')).at(-1);
    assert(provOf(last) === 'openai', `fresh consent should name openai, got ${provOf(last)}`);
    intercept.transcribe = false;
  });

  await rec.step('restore: a crafted backup with a recomputed checksum and INV-99999999999999999999 is rejected through the real restore UI; the book is unchanged and a normal sale still works', async () => {
    await tab(biz, 'home');
    const seeded = await biz.evaluate(async () => {
      const { book } = window.__hisabooTest.state; const save = async d => { const pv = await book.preview(d); if (!pv.valid) throw new Error(JSON.stringify([pv.errors, pv.blocking])); await book.confirm(d, { confirmed: true, digest: pv.digest }); };
      await save(book.newDraft('party', { name: 'Asha Stores', customer: true }));
      const view = await book.view(); const party = view.parties()[0].docId;
      await save(book.newDraft('sale', { partyId: party, lines: [], amount: '500', paidNow: '0' }));
      const backup = JSON.parse(await book.backup());
      backup.contexts[0].payload.entries.find(e => e.kind === 'sale').data.number = 'INV-99999999999999999999';
      const { sha256Text, canonical } = await import('/biz/sha256.js');
      backup.contexts[0].sha256 = sha256Text(canonical({ entries: backup.contexts[0].payload.entries }));
      window.__hisabooTest.state.view = await book.view();
      return { text: JSON.stringify(backup), entries: (await book.store.read()).length };
    });
    const file = join(SCRATCH, 'crafted-restore.json'); writeFileSync(file, seeded.text);
    await tab(biz, 'import');
    await (await biz.$('[data-testid="restore-file"]')).uploadFile(file); await biz.waitForSelector('[data-testid="restore-error"]', { timeout: 8000 });
    const msg = await text(biz, '[data-testid="restore-error"]'); assert(/not a valid document number/i.test(msg), msg);
    assert(!(await biz.$('[data-testid="restore-confirm"]')), 'a rejected backup offered a confirm button');
    const after = await biz.evaluate(async () => ({ n: (await window.__hisabooTest.state.book.store.read()).length, next: (await window.__hisabooTest.state.book.view()).nextNumber('sale') }));
    assert(after.n === seeded.entries && after.next === 'INV-0002', JSON.stringify(after));
    const sale = await biz.evaluate(async () => { const { book } = window.__hisabooTest.state; const party = (await book.view()).parties()[0].docId; const d = book.newDraft('sale', { partyId: party, lines: [], amount: '250', paidNow: '0' }); const pv = await book.preview(d); await book.confirm(d, { confirmed: true, digest: pv.digest }); return (await book.view()).list('sale').map(s => s.latest.data.number); });
    assert(JSON.stringify(sale) === JSON.stringify(['INV-0001', 'INV-0002']), JSON.stringify(sale));
  });

  await rec.step('import: two identical unreferenced rows both import through the UI; the same file again is a no-op; a shared reference is explained as a duplicate', async () => {
    const csv = join(SCRATCH, 'repeat.csv'); writeFileSync(csv, 'date,party,type,amount,reference\n2026-11-01,Asha Stores,sale,500,\n2026-11-01,Asha Stores,sale,500,\n2026-11-02,Asha Stores,sale,70,B-1\n2026-11-02,Asha Stores,sale,70,B-1\n');
    await tab(biz, 'import');
    await setField(biz, 'What is in this file', 'ledger', '[data-testid="csv-import"]');
    await (await biz.$('[data-testid="csv-file"]')).uploadFile(csv); await biz.waitForSelector('[data-testid="map-date"]', { timeout: 8000 });
    await click(biz, 'csv-preview'); await biz.waitForSelector('[data-testid="import-preview"]');
    const counts = await text(biz, '[data-testid="import-counts"]'); assert(/3 ready/.test(counts) && /1 already in your book/.test(counts), counts);
    const panel = await text(biz, '[data-testid="import-preview"]');
    assert(/no reference to tell them apart/i.test(panel) && /Same reference “B-1”/.test(panel), panel);
    await click(biz, 'csv-confirm'); await biz.waitForSelector('[data-testid="import-done"]');
    const sales = await biz.evaluate(async () => (await window.__hisabooTest.state.book.view()).list('sale').filter(s => s.latest.data.source === 'import').map(s => s.latest.data.totalPaise).sort((a, c) => a - c));
    assert(JSON.stringify(sales) === JSON.stringify([7000, 50000, 50000]), JSON.stringify(sales));
    await tab(biz, 'import'); await (await biz.$('[data-testid="csv-file"]')).uploadFile(csv); await biz.waitForSelector('[data-testid="map-date"]');
    await click(biz, 'csv-preview'); await biz.waitForSelector('[data-testid="import-counts"]');
    const again = await text(biz, '[data-testid="import-counts"]'); assert(/0 ready/.test(again), again);
    assert(await biz.$eval('[data-testid="csv-confirm"]', e => e.disabled), 'retry could be confirmed');
    assert((await biz.evaluate(async () => (await window.__hisabooTest.state.book.view()).list('sale').filter(s => s.latest.data.source === 'import').length)) === 3, 'retry added entries');
  });

  await rec.step('two real tabs over one IndexedDB: a stale import preview cannot duplicate a party another tab created; retry of a committed batch returns the existing result', async () => {
    const tabB = await b.browser.newPage();
    await tabB.goto(`${origin()}/business.html?db=${db}`); await tabB.waitForSelector('[data-testid^="panel-"]', { timeout: 15000 });
    const preview = await biz.evaluate(async () => {
      const { readFile, suggestMapping, buildImportPlan } = await import('/biz/import.js'); const { book } = window.__hisabooTest.state;
      const file = readFile(new TextEncoder().encode('name,role\nRao Traders,customer\nSen Mills,supplier\n'), 'p.csv');
      const plan = buildImportPlan({ target: 'parties', file, mapping: suggestMapping('parties', file.headers), view: await book.view() });
      const pv = await book.previewBatch(plan.batch); window.__stale = { plan, pv }; return { ok: pv.valid, rows: plan.counts };
    });
    assert(preview.ok && preview.rows.ok === 2, JSON.stringify(preview));
    await tabB.evaluate(async () => { const { book } = window.__hisabooTest.state; const d = book.newDraft('party', { name: 'Rao Traders', customer: true }); const pv = await book.preview(d); await book.confirm(d, { confirmed: true, digest: pv.digest }); });
    const stale = await biz.evaluate(async () => { const { book } = window.__hisabooTest.state; const { plan, pv } = window.__stale; try { await book.confirmBatch(plan.batch, { confirmed: true, digest: pv.digest }); return 'accepted'; } catch (e) { return e.message; } });
    assert(/changed since you previewed/i.test(stale), stale);
    const raos = await tabB.evaluate(async () => (await window.__hisabooTest.state.book.view()).parties().filter(p => p.latest.data.name === 'Rao Traders').length);
    assert(raos === 1, `duplicate party created: ${raos}`);
    // both tabs now preview the SAME file against the new state; tab A commits, tab B then confirms the identical batch
    const plan = async page => page.evaluate(async () => {
      const { readFile, suggestMapping, buildImportPlan } = await import('/biz/import.js'); const { book } = window.__hisabooTest.state;
      const file = readFile(new TextEncoder().encode('name,role\nRao Traders,customer\nSen Mills,supplier\n'), 'p.csv');
      const p = buildImportPlan({ target: 'parties', file, mapping: suggestMapping('parties', file.headers), view: await book.view() });
      window.__batch = { plan: p, pv: await book.previewBatch(p.batch) }; return p.counts;
    });
    const [ca, cb] = [await plan(biz), await plan(tabB)];
    assert(ca.ok === 1 && ca.duplicate === 1 && cb.ok === 1, JSON.stringify([ca, cb]));
    const commit = page => page.evaluate(async () => { const { book } = window.__hisabooTest.state; const { plan, pv } = window.__batch; return book.confirmBatch(plan.batch, { confirmed: true, digest: pv.digest }); });
    const first = await commit(biz); assert(first.duplicate === false && first.count === 1, JSON.stringify(first));
    const second = await commit(tabB); assert(second.duplicate === true && second.count === 1, JSON.stringify(second));
    assert((await tabB.evaluate(async () => (await window.__hisabooTest.state.book.view()).parties().filter(p => p.latest.data.name === 'Sen Mills').length)) === 1, 'retry from the second tab added a party');
    await tabB.close();
  });

  await rec.step('console: no unexpected errors (409 responses are expected and filtered)', async () => { assert(problems.length === 0, problems.slice(0, 5).join(' | ')); });
} catch (error) {
  console.log('STOPPED:', error.message); process.exitCode = 1;
  if (biz) console.log('biz session', JSON.stringify(await biz.evaluate(() => { const t = window.__hisabooTest; return { mode: t.session.speechMode, ctlMode: t.session.speech.speechMode, voice: t.session.speech.hostedVoice, prov: t.session.speech.hostedProvider, st: t.state.speechMode, reply: t.state.reply, rec: t.session.recorder.state, vs: document.querySelector('[data-testid="voice-state"]')?.textContent, consent: document.querySelector('[data-testid="voice-consent"]')?.checked, stt: t.session.stt.activeId }; }).catch(e => e.message)));
  for (const [n, pg] of [['wage', wage], ['biz', biz]]) if (pg) console.log(n, 'requests', JSON.stringify(reqs[n].map(r => [r.url.replace(/^.*\/api\/voice\//, ''), r.body.slice(0, 80)])), 'status', await pg.evaluate(() => (document.querySelector('#status')?.textContent || document.querySelector('[data-testid="voice-state"]')?.textContent || '').slice(0, 300)).catch(() => '?'));
} finally {
  const out = rec.save(join(ART, 'receipts')); console.log(JSON.stringify({ passed: out.passed, steps: out.checks.length, problems: problems.slice(0, 5) }));
  await b.close().catch(() => {}); rmSync(profile, { recursive: true, force: true }); await srv.stop();
}
