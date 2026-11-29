import { writeFileSync, mkdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
// puppeteer-core comes from an explicit PUPPETEER_CORE (absolute file path) or the optional pinned dev dependency (`npm ci`).
function resolvePuppeteer() {
  if (process.env.PUPPETEER_CORE) {
    if (!isAbsolute(process.env.PUPPETEER_CORE)) throw new Error('PUPPETEER_CORE must be an absolute path to the puppeteer-core ES module.');
    return pathToFileURL(process.env.PUPPETEER_CORE).href;
  }
  try { return import.meta.resolve('puppeteer-core'); }
  catch { throw new Error('puppeteer-core was not found. Run `npm ci` in the repository root to install the optional dev dependency, or set PUPPETEER_CORE to its absolute path. See README.md, "Optional browser tests".'); }
}
export const PUPPETEER = resolvePuppeteer();
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export class Recorder {
  constructor(name) { this.name = name; this.checks = []; this.started = new Date().toISOString(); }
  async step(name, fn) {
    const t = Date.now();
    try { const detail = await fn(); this.checks.push({ name, passed: true, ms: Date.now() - t, ...(detail && typeof detail === 'object' ? { detail } : {}) }); console.log('  ok  ', name); }
    catch (error) { this.checks.push({ name, passed: false, ms: Date.now() - t, error: String(error.message || error).slice(0, 600) }); console.log('  FAIL', name, '-', String(error.message || error).slice(0, 400)); throw error; }
  }
  save(dir) { mkdirSync(dir, { recursive: true }); const out = { name: this.name, started: this.started, finished: new Date().toISOString(), passed: this.checks.every(c => c.passed), checks: this.checks }; writeFileSync(join(dir, `${this.name}.json`), JSON.stringify(out, null, 1)); return out; }
}
export const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
// Page helpers: fill by visible label inside a scope (CSS selector). Dispatches real input/change events.
export async function setField(page, label, value, scope = '#app') {
  const ok = await page.evaluate((label, value, scope) => {
    const root = document.querySelector(scope); if (!root) return 'no scope ' + scope;
    const lab = [...root.querySelectorAll('label')].find(l => l.textContent.trim().startsWith(label));
    if (!lab) return 'no label ' + label;
    const el = document.getElementById(lab.getAttribute('for')); if (!el) return 'no control';
    if (el.tagName === 'SELECT') { const opt = [...el.options].find(o => o.value === value) || [...el.options].find(o => o.textContent.trim().startsWith(value)); if (!opt) return `no option ${value} in ${[...el.options].map(o => o.textContent).join('|')}`; el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; }
    if (el.type === 'checkbox') { el.checked = Boolean(value); el.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; }
    el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return 'ok';
  }, label, value, scope);
  if (ok !== 'ok') throw new Error(`setField(${label}): ${ok}`);
}
// DOM click: puppeteer's synthesized mouse events crash this Chrome-for-Testing build on macOS, so controls are clicked via element.click().
export const domClick = (page, selector) => page.$eval(selector, e => { if (e.disabled) throw new Error('control is disabled'); e.click(); });
export const click = async (page, testid) => { await page.waitForSelector(`[data-testid="${testid}"]`, { visible: true, timeout: 8000 }); await domClick(page, `[data-testid="${testid}"]`); };
export const text = (page, sel) => page.$eval(sel, e => e.innerText);
export const waitText = (page, sel, re, timeout = 8000) => page.waitForFunction((sel, src) => { const e = document.querySelector(sel); return e && new RegExp(src).test(e.innerText); }, { timeout, polling: 100 }, sel, re.source);
export async function tab(page, id) { await click(page, `tab-${id}`); await page.waitForSelector(`[data-testid="panel-${id}"]`); }
// check a checkbox by its label (checkbox rows are .check)
export async function review(page) { await click(page, 'review-btn'); await page.waitForSelector('[data-testid="review-panel"]', { timeout: 8000 }); }
export async function save(page) {
  await click(page, 'confirm-save');
  try { await page.waitForFunction(() => /^Saved/.test(document.querySelector('#status')?.textContent || ''), { timeout: 8000, polling: 100 }); }
  catch (error) { throw new Error(`save did not complete. status="${await page.$eval('#status', e => e.textContent)}" errors="${await page.$$eval('.field-error', es => es.map(e => e.textContent).filter(Boolean).join(' | '))}"`); }
  await page.evaluate(() => { document.querySelector('#status').textContent = ''; }); // so the next save is observed afresh
}
