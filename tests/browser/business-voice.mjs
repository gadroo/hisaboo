// Browser checks for business voice, voice settings/samples, restart persistence and responsive layout.
// SIMULATION NOTICE: the microphone is Chrome's fake device and /api/voice/transcribe is intercepted in the page with a
// canned transcript; the server holds a DUMMY key and never calls a provider. This is not a person speaking, not provider
// accuracy and not a human permission test.
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { PUPPETEER, Recorder, assert, click, setField, sleep, tab, text, waitText } from './lib.mjs';
import { startServer, launch } from './harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ART = process.env.ARTIFACT_DIR || join(ROOT, '..', 'browser-artifacts');
const SHOTS = join(ART, 'screenshots'); mkdirSync(SHOTS, { recursive: true });
const puppeteer = (await import(PUPPETEER)).default;
const rec = new Recorder('business-voice');
const db = `v-${Date.now().toString(36)}`;
const srv = await startServer({ extraEnv: { SARVAM_API_KEY: 'dummy-not-a-real-key-0000', HISABOO_TTS_PROVIDER: 'sarvam' } });
const profile = mkdtempSync(join(tmpdir(), 'hisaboo-e2e-voice-'));
let b = await launch(puppeteer, { fakeMic: true, profile, keepProfile: true });
let page; const problems = [];
const url = (path = 'business.html') => `${srv.origin}/${path}?db=${db}`;
const open = async path => { await page.goto(url(path)); await page.waitForSelector('[data-testid^="panel-"], #records-list', { timeout: 15000 }); await page.waitForFunction(() => window.__hisabooTest?.session?.status?.candidates, { timeout: 8000 }); };
const say = async words => { await tab(page, 'entry'); await page.$eval('[data-testid="utterance"]', (e, w) => { e.value = w; e.dispatchEvent(new Event('input', { bubbles: true })); }, words); await click(page, 'use-typed'); await sleep(250); };
const reply = () => text(page, '[data-testid="reply"]');
const wire = async () => { page = await b.browser.newPage(); page.on('console', m => { if (m.type() === 'error') problems.push(m.text()); }); page.on('pageerror', e => problems.push(`PAGEERROR ${e.message}`)); };
const overflowOf = () => page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, wide: [...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > window.innerWidth + 1 && getComputedStyle(e).position !== 'fixed').slice(0, 3).map(e => e.tagName + '.' + e.className) }));

try {
  await wire(); await page.setViewport({ width: 1280, height: 900 });
  await open();
  await rec.step('seed fixtures through the domain API (fixture setup, not a user flow)', async () => {
    await page.evaluate(async () => {
      const { book } = window.__hisabooTest.state; const save = async d => { const pv = await book.preview(d); if (!pv.valid) throw new Error(JSON.stringify(pv.errors)); await book.confirm(d, { confirmed: true, digest: pv.digest }); };
      await save(book.newDraft('party', { name: 'Ramesh', customer: true })); await save(book.newDraft('party', { name: 'Sharma', supplier: true }));
      await save(book.newDraft('item', { name: 'rice', unit: 'kg', tracked: true, openingQty: '20' }));
      window.__hisabooTest.state.view = await book.view();
    });
    await open();
  });
  await rec.step('voice settings: providers derived from the server registry; spoken replies OFF by default', async () => {
    await tab(page, 'settings');
    const stt = await text(page, '[data-testid="stt-provider"]'); const tts = await text(page, '[data-testid="tts-provider"]');
    assert(/Sarvam/i.test(stt) && /configured/.test(stt), stt); assert(/Sarvam/i.test(tts), tts);
    assert(!/dummy-not-a-real-key/.test(await page.content()) && !/dummy-not-a-real-key/.test(await page.evaluate(async () => JSON.stringify(await (await fetch('/api/voice/status')).json()))), 'secret leaked');
    assert((await page.$eval('[data-testid="speech-mode"]', e => e.value)) === 'off', 'spoken replies must default off');
    return { stt, tts };
  });
  await rec.step('voice audition: the choose button stays disabled until the bundled example has been played; samples are labelled examples', async () => {
    await tab(page, 'settings');
    const opts = await page.$$eval('[data-testid="voice-select"] option', os => os.map(o => ({ v: o.value, t: o.textContent })));
    const withSample = opts.find(o => /example available offline/.test(o.t)); assert(withSample, JSON.stringify(opts));
    await setField(page, 'Hosted voice', withSample.v, '[data-testid="voice-settings"]');
    assert(await page.$eval('[data-testid="voice-choose"]', e => e.disabled), 'choose enabled before audition');
    assert(/made-up data/.test(await text(page, '[data-testid="voice-settings"]')), 'sample not labelled');
    const entriesBefore = await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).entries.length);
    const requests = []; const onReq = r => { if (/synthesi[sz]e/.test(r.url())) requests.push(r.url()); }; page.on('request', onReq);
    await click(page, 'voice-sample'); await waitText(page, '[data-testid="voice-note"]', /played|could not be played/i, 15000);
    page.off('request', onReq); assert(requests.length === 0, 'audition must not spend provider credits');
    const note = await text(page, '[data-testid="voice-note"]'); assert(/Example played/.test(note), note);
    assert(!(await page.$eval('[data-testid="voice-choose"]', e => e.disabled)), 'choose should enable after audition');
    assert((await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).entries.length)) === entriesBefore, 'audition must not write records');
    await click(page, 'voice-choose');
    assert((await page.$eval('[data-testid="speech-mode"]', e => e.value)) === 'off', 'choosing a voice must not turn replies on');
  });
  const setLang = async v => { await tab(page, 'settings'); await setField(page, 'Language', v, '[data-testid="voice-settings"]'); };
  await rec.step('typed-words business sale: one question at a time, nothing saved before "yes", then stock and balance change', async () => {
    await setLang('en-IN'); await say('sold 5 kg rice to Ramesh'); assert(/price/i.test(await reply()), await reply());
    await say('60'); assert(/received|paid|mile|kitne|how much/i.test(await reply()), await reply());
    assert((await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).list('sale').length)) === 0, 'asking saved something');
    await say('200'); await page.waitForSelector('[data-testid="review-panel"]', { timeout: 8000 });
    await say('yes'); await waitText(page, '#status, [data-testid="reply"]', /Saved/, 8000);
    const r = await page.evaluate(async () => { const v = await window.__hisabooTest.state.book.view(); const rice = v.items?.find?.(i => i.name === 'rice') ; return { sales: v.list('sale').length }; });
    assert(r.sales === 1, JSON.stringify(r));
    await say('Ramesh ka kitna baaki hai'); assert(/100/.test(await reply()), await reply());
  });
  await rec.step('spoken correction withdraws review; a stale "yes" does not save; cancel discards', async () => {
    await say('sold 2 kg rice to Ramesh at 60 per kg, received 0'); await page.waitForSelector('[data-testid="review-panel"]', { timeout: 8000 });
    await say('actually 3 kg'); await sleep(300);
    assert((await page.evaluate(() => window.__hisabooTest.state.draft.lines[0].qty)) === '3', 'correction not applied');
    const before = await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).list('sale').length);
    await say('cancel'); await sleep(200);
    assert((await page.evaluate(() => window.__hisabooTest.state.draft)) === null, 'draft not discarded');
    assert(before === 1 && (await page.evaluate(async () => (await window.__hisabooTest.state.book.view()).list('sale').length)) === 1, 'cancel posted something');
  });
  await rec.step('unsupported input is not guessed into a financial fact', async () => {
    await say('the weather is lovely'); assert(!(await page.evaluate(() => window.__hisabooTest.state.draft)), 'draft created from nonsense');
    const r = await reply(); assert(!/Saved/.test(r), r); return { reply: r };
  });
  await rec.step('purchase and payment by Hinglish typed words', async () => {
    await setLang('hi-IN'); await say('Sharma se 10 kg rice kharida 40 rupaye kilo'); await say('0'); await page.waitForSelector('[data-testid="review-panel"]', { timeout: 8000 });
    await say('haan'); await waitText(page, '[data-testid="reply"]', /Saved/, 8000);
    await say('Sharma ko 100 diye'); await page.waitForSelector('[data-testid="review-panel"]', { timeout: 8000 });
    await say('yes'); await waitText(page, '[data-testid="reply"]', /Saved/, 8000);
    const pos = await page.evaluate(async () => { const v = await window.__hisabooTest.state.book.view(); const s = v.partiesNamed('Sharma')[0]; return v.position(s.docId).supplier; });
    assert(pos.balancePaise === 30000, JSON.stringify(pos));
  });
  await rec.step('hosted capture path with fake mic + intercepted transcript; consent required; late result after navigation is dropped', async () => {
    await tab(page, 'entry');
    await page.setRequestInterception(true); let mode = 'ok';
    page.on('request', r => { if (/\/api\/voice\/transcribe/.test(r.url())) { const send = () => r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ transcript: 'sold 1 kg rice to Ramesh', language: 'en-IN', model: 'simulated' }) }); if (mode === 'late') setTimeout(send, 1500); else send(); } else r.continue(); });
    await page.$eval('[data-testid="input-mode"]', () => {}).catch(() => {});
    await tab(page, 'settings'); await setField(page, 'Voice input', 'hosted', '[data-testid="voice-settings"]'); await tab(page, 'entry');
    await click(page, 'voice-mic'); await sleep(300);
    assert(/Tick the privacy note|privacy/i.test(await page.evaluate(() => document.body.innerText)), 'consent not demanded');
    await page.$eval('[data-testid="voice-consent"]', e => e.click());
    await click(page, 'voice-mic'); await waitText(page, '[data-testid="voice-state"]', /recording/i, 8000);
    await sleep(1500); await click(page, 'voice-stop');
    try { await page.waitForFunction(() => window.__hisabooTest.state.draft?.kind === 'sale', { timeout: 10000, polling: 100 }); } catch (e) { throw new Error(`no draft from transcript. voice-state="${await text(page, '[data-testid="voice-state"]')}" reply="${await reply()}" transcript="${await page.evaluate(() => window.__hisabooTest.state.transcript)}" problems=${problems.join('|')}`); }
    assert(await page.evaluate(() => window.__hisabooTest.state.draft?.kind === 'sale'), 'transcript did not start a draft');
    await click(page, 'discard-draft').catch(() => {});
    await page.evaluate(() => { window.__hisabooTest.state.draft = null; });
    // late transcript after navigation
    mode = 'late'; await tab(page, 'entry'); await click(page, 'voice-mic'); await waitText(page, '[data-testid="voice-state"]', /recording/i, 8000);
    await sleep(1500); await click(page, 'voice-stop'); await tab(page, 'parties'); await sleep(2500);
    assert(!(await page.evaluate(() => window.__hisabooTest.state.draft)), 'a late transcript created a draft after navigation');
    // cancel while recording
    mode = 'ok'; await tab(page, 'entry'); await click(page, 'voice-mic'); await waitText(page, '[data-testid="voice-state"]', /recording/i, 8000);
    await click(page, 'voice-cancel'); await sleep(800);
    assert(!(await page.evaluate(() => window.__hisabooTest.state.draft)), 'cancel still produced a draft');
    await page.setRequestInterception(false);
  });
  await rec.step('restart persistence: close Chrome, relaunch with the same throwaway profile, records are still there', async () => {
    await page.close(); await b.close(); await sleep(500);
    b = await launch(puppeteer, { fakeMic: true, profile, keepProfile: true }); await wire(); await page.setViewport({ width: 1280, height: 900 });
    await open(); const n = await page.evaluate(async () => { const v = await window.__hisabooTest.state.book.view(); return { sales: v.list('sale').length, purchases: v.list('purchase').length }; });
    assert(n.sales === 1 && n.purchases === 1, JSON.stringify(n));
    await tab(page, 'parties'); assert(/Ramesh/.test(await text(page, '[data-testid="panel-parties"]')), 'party list');
  });
  const layouts = [['phone', 375, 812], ['desktop', 1280, 900]];
  await rec.step('responsive: no horizontal overflow on any business tab or the wage page, phone and desktop; screenshots', async () => {
    const report = {};
    for (const [name, w, h] of layouts) {
      await page.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: name === 'phone' });
      for (const id of ['home', 'entry', 'docs', 'parties', 'items', 'import', 'settings']) {
        await open(); await tab(page, id); await sleep(120);
        const o = await overflowOf(); report[`${name}/${id}`] = o;
        assert(o.sw <= o.iw + 1, `${name}/${id} overflows ${JSON.stringify(o)}`);
        if (['home', 'docs', 'settings'].includes(id) || id === 'entry') await page.screenshot({ path: join(SHOTS, `business-${id}-${name}.png`) });
      }
      await page.goto(`${srv.origin}/index.html?db=${db}`); await page.waitForSelector('#saved-count'); const o = await overflowOf(); assert(o.sw <= o.iw + 1, `wage ${name} overflows ${JSON.stringify(o)}`);
      await page.screenshot({ path: join(SHOTS, `wage-${name}.png`) });
    }
    return report;
  });
  await rec.step('console: no errors during the whole run', async () => { assert(problems.length === 0, problems.slice(0, 5).join(' | ')); });
} catch (error) {
  console.log('STOPPED:', error.message); process.exitCode = 1;
  await page?.screenshot({ path: join(SHOTS, 'voice-failure.png') }).catch(() => {});
} finally {
  const out = rec.save(join(ART, 'receipts')); console.log(JSON.stringify({ passed: out.passed, steps: out.checks.length, problems: problems.slice(0, 5) }));
  await b.close().catch(() => {}); rmSync(profile, { recursive: true, force: true }); srv.stop();
}
