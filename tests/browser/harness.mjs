// Shared harness for the real-browser checks. Starts the app server on a free loopback port with NO provider keys,
// launches Chrome for Testing with a throwaway profile, and tears both down. Fake mic flags are SIMULATIONS
// (a synthetic tone), never proof of a person's microphone or speech accuracy.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Browser: CHROME_BIN, else a common install location for this OS. Fails with an instruction if none exists.
const BROWSER_DEFAULTS = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
};
function resolveChrome() {
  if (process.env.CHROME_BIN) {
    if (!existsSync(process.env.CHROME_BIN)) throw new Error(`CHROME_BIN does not exist: ${process.env.CHROME_BIN}`);
    return process.env.CHROME_BIN;
  }
  const found = (BROWSER_DEFAULTS[platform()] || []).find(existsSync);
  if (!found) throw new Error('No Chrome or Chromium was found. Install one or set CHROME_BIN to its executable path. See README.md, "Optional browser tests".');
  return found;
}
export const CHROME = resolveChrome();
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// Single-flight: only one browser run at a time (8 GiB machine). A lock left by a dead process is replaced; a live one aborts.
// A watchdog ends a hung run: it kills only the server child this harness started, then exits (puppeteer reaps its own Chrome).
const LOCK = join(tmpdir(), 'hisaboo-browser-run.lock');
function acquireLock() {
  if (existsSync(LOCK)) {
    const pid = Number(readFileSync(LOCK, 'utf8'));
    let alive = false; try { process.kill(pid, 0); alive = true; } catch { /* stale lock */ }
    if (alive && pid !== process.pid) throw new Error(`another browser run (pid ${pid}) is active; refusing to start a second one`);
  }
  writeFileSync(LOCK, String(process.pid));
}
const releaseLock = () => { try { if (Number(readFileSync(LOCK, 'utf8')) === process.pid) rmSync(LOCK); } catch { /* gone */ } };
process.on('exit', releaseLock);

export async function startServer({ extraEnv = {}, port: fixedPort = 0 } = {}) {
  acquireLock();
  const port = fixedPort || await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/KEY|TOKEN|SECRET|PROVIDER/i.test(k)));
  const child = spawn('python3', ['run.py'], { cwd: ROOT, env: { ...env, ...extraEnv, PORT: String(port), HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', d => { log += d; }); child.stderr.on('data', d => { log += d; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  for (let i = 0; i < 60 && !log.includes('hisaboo ready'); i += 1) await new Promise(r => setTimeout(r, 100));
  if (!log.includes('hisaboo ready')) { child.kill(); throw new Error(`server did not start: ${log}`); }
  const watchdog = setTimeout(() => { console.error('WATCHDOG: run exceeded its time limit'); child.kill('SIGTERM'); process.exit(2); }, Number(process.env.RUN_TIMEOUT_MS || 900000));
  watchdog.unref();
  return { port, origin: `http://127.0.0.1:${port}`, log: () => log, exited, stop: () => { clearTimeout(watchdog); child.kill('SIGTERM'); releaseLock(); return exited; } };
}

export async function launch(puppeteer, { fakeMic = false, args = [], profile = mkdtempSync(join(tmpdir(), 'hisaboo-e2e-')), keepProfile = false } = {}) {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, dumpio: Boolean(process.env.DUMPIO), userDataDir: profile, args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--autoplay-policy=no-user-gesture-required', ...(fakeMic ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] : []), ...args] });
  return { browser, profile, close: async () => { await browser.close(); if (!keepProfile) rmSync(profile, { recursive: true, force: true }); } };
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
