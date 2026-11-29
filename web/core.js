import { MAX_PAISE, todayISO, parseRupees, decimalRupees, formatMoney, numberWords, spokenMoney } from './money.js';
export { todayISO, parseRupees, formatMoney, numberWords, spokenMoney };
// Storage and backup identifiers keep their original names so notebooks already saved
// in this browser origin stay readable after the hisaboo rename. They are not branding.
const FORMAT = 'wage-notebook-v1';
export const STORAGE_NAME = 'wage-notebook-v1';
const clone = value => JSON.parse(JSON.stringify(value));
const employerKey = value => value.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-IN');
const identifier = () => globalThis.crypto.randomUUID();

export function newDraft(overrides = {}) {
  return { id: identifier(), targetId: null, baseRevision: 0, kind: 'work', employer: '', date: todayISO(), days: '', rate: '', received: '', note: '', transcript: '', ...overrides };
}

function validDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text;
}
export function previewDraft(draft) {
  const errors = {};
  const employer = String(draft.employer ?? '').trim().replace(/\s+/g, ' ');
  if (!employer || employer.length > 80 || /[\u0000-\u001f]/.test(employer)) errors.employer = 'Choose a name or label, at most 80 characters.';
  if (!['work', 'payment'].includes(draft.kind)) errors.kind = 'Choose work or payment.';
  if (!validDate(String(draft.date ?? ''))) errors.date = 'Choose a valid date for this notebook entry.';
  let days100 = 0;
  let ratePaise = 0;
  let receivedPaise = 0;
  if (draft.kind === 'work') {
    const dayText = String(draft.days ?? '').trim();
    if (!/^\d+(?:\.5|\.0)?$/.test(dayText) || Number(dayText) <= 0 || Number(dayText) > 365) errors.days = 'Enter 0.5 to 365 days, in half-day steps.';
    else days100 = Math.round(Number(dayText) * 100);
    try { ratePaise = parseRupees(draft.rate); if (!ratePaise) throw new Error(); }
    catch { errors.rate = 'Enter a positive daily rate in rupees.'; }
  }
  try {
    receivedPaise = parseRupees(draft.received);
    if (draft.kind === 'payment' && !receivedPaise) throw new Error();
  } catch { errors.received = draft.kind === 'payment' ? 'Enter the positive payment received.' : 'Enter payment received; use 0 only if none was received.'; }
  const earnedPaise = Math.floor((days100 * ratePaise + 50) / 100);
  if (!Number.isSafeInteger(earnedPaise) || earnedPaise > MAX_PAISE) errors.rate = 'This work amount is outside the supported range.';
  const note = String(draft.note ?? '').trim();
  if (note.length > 300) errors.note = 'Keep the note under 300 characters.';
  const transcript = String(draft.transcript ?? '').trim();
  if (transcript.length > 2000) errors.transcript = 'This entry is too long. Use a shorter account.';
  const record = { kind: draft.kind, employer, date: String(draft.date ?? ''), days100, ratePaise, earnedPaise, receivedPaise, note, transcript };
  return { valid: Object.keys(errors).length === 0, errors, record };
}

function validateEvent(event) {
  if (!event || typeof event !== 'object' || typeof event.eventId !== 'string' || !event.eventId || typeof event.recordId !== 'string' || !event.recordId || !Number.isInteger(event.revision) || event.revision < 1 || event.previousRevision !== event.revision - 1 || !Number.isFinite(Date.parse(event.createdAt))) throw new Error('The saved journal is not valid. No data has been reset.');
  const data = event.data;
  if (!data || !Number.isSafeInteger(data.days100) || !Number.isSafeInteger(data.ratePaise) || !Number.isSafeInteger(data.earnedPaise) || !Number.isSafeInteger(data.receivedPaise) || data.days100 < 0 || data.ratePaise < 0 || data.receivedPaise < 0) throw new Error('A saved record is invalid. No data has been reset.');
  const normalized = previewDraft({ ...data, days: String(data.days100 / 100), rate: decimalRupees(data.ratePaise), received: decimalRupees(data.receivedPaise) });
  if (!normalized.valid || JSON.stringify(normalized.record) !== JSON.stringify(data)) throw new Error('A saved record does not match its recorded amounts. No data has been reset.');
}

export function validateJournal(events) {
  if (!Array.isArray(events) || events.length > 100000) throw new Error('The saved journal is unreadable.');
  const groups = new Map();
  const seen = new Set();
  for (const event of events) {
    validateEvent(event);
    if (seen.has(event.eventId)) throw new Error('The saved journal contains duplicate operations.');
    seen.add(event.eventId);
    if (!groups.has(event.recordId)) groups.set(event.recordId, []);
    groups.get(event.recordId).push(event);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.revision - b.revision);
    group.forEach((event, index) => { if (event.revision !== index + 1) throw new Error('The saved correction history is incomplete.'); });
  }
  return groups;
}

function checkAppend(events, event) {
  validateEvent(event);
  const groups = validateJournal(events);
  const previous = events.find(item => item.eventId === event.eventId);
  if (previous) {
    if (previous.recordId !== event.recordId || JSON.stringify(previous.data) !== JSON.stringify(event.data)) throw new Error('This operation was already saved. Start a new entry or choose Edit.');
    return previous;
  }
  const revisions = groups.get(event.recordId) || [];
  const revision = revisions.length ? revisions[revisions.length - 1].revision : 0;
  if (event.previousRevision !== revision) throw new Error('This entry changed in another tab. Reload it before correcting it.');
  return null;
}

function currentRecords(events) {
  const groups = validateJournal(events);
  return [...groups.entries()].map(([id, revisions]) => {
    const last = revisions[revisions.length - 1];
    return { id, revision: last.revision, createdAt: revisions[0].createdAt, updatedAt: last.createdAt, ...clone(last.data) };
  }).sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

// Overall view derived only from per-employer balances of saved records. Money one
// employer overpaid is never netted against another employer's pending amount.
export function summarize(balances) {
  const total = { earnedPaise: 0, receivedPaise: 0, pendingPaise: 0, advancePaise: 0, accounts: balances.length, entries: 0 };
  for (const balance of balances) {
    total.earnedPaise += balance.earnedPaise;
    total.receivedPaise += balance.receivedPaise;
    total.entries += balance.entries;
    if (balance.netPaise > 0) total.pendingPaise += balance.netPaise;
    else total.advancePaise += -balance.netPaise;
  }
  if (![total.earnedPaise, total.receivedPaise, total.pendingPaise, total.advancePaise].every(Number.isSafeInteger)) throw new Error('The notebook totals exceed the supported range.');
  return total;
}

export class MemoryStore {
  constructor(events = []) { this.events = clone(events); }
  async read() { return clone(this.events); }
  async append(event) {
    const previous = checkAppend(this.events, event);
    if (previous) return { event: clone(previous), duplicate: true };
    this.events.push(clone(event));
    return { event: clone(event), duplicate: false };
  }
}

class BrowserStore {
  constructor(database) { this.database = database; }
  async read() {
    return new Promise((resolve, reject) => {
      const transaction = this.database.transaction('events', 'readonly');
      const request = transaction.objectStore('events').getAll();
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error || new Error('Cannot read the saved notebook.'));
      transaction.onabort = () => reject(transaction.error || new Error('Reading the notebook was interrupted.'));
    });
  }
  async append(event) {
    return new Promise((resolve, reject) => {
      const transaction = this.database.transaction('events', 'readwrite');
      const store = transaction.objectStore('events');
      let result;
      let failure;
      const request = store.getAll();
      request.onsuccess = () => {
        try {
          const previous = checkAppend(request.result, event);
          result = { event: previous || event, duplicate: Boolean(previous) };
          if (!previous) store.add(event);
        } catch (error) { failure = error; transaction.abort(); }
      };
      transaction.oncomplete = () => resolve(clone(result));
      transaction.onerror = () => reject(failure || transaction.error || new Error('Save failed. Your draft is still available.'));
      transaction.onabort = () => reject(failure || transaction.error || new Error('Save interrupted. Your draft is still available.'));
    });
  }
  close() { this.database.close(); }
}

export class Notebook {
  constructor(store, { now = () => new Date().toISOString() } = {}) { this.store = store; this.now = now; }
  async records() { return currentRecords(await this.store.read()); }
  async history(recordId) {
    const events = await this.store.read();
    validateJournal(events);
    return events.filter(event => event.recordId === recordId).sort((a, b) => a.revision - b.revision);
  }
  async balances() {
    const map = new Map();
    for (const record of await this.records()) {
      const key = employerKey(record.employer);
      if (!map.has(key)) map.set(key, { employer: record.employer, earnedPaise: 0, receivedPaise: 0, netPaise: 0, entries: 0 });
      const balance = map.get(key);
      balance.earnedPaise += record.earnedPaise;
      balance.receivedPaise += record.receivedPaise;
      balance.netPaise = balance.earnedPaise - balance.receivedPaise;
      balance.entries += 1;
      if (![balance.earnedPaise, balance.receivedPaise, balance.netPaise].every(Number.isSafeInteger)) throw new Error('The notebook totals exceed the supported range.');
    }
    return [...map.values()].sort((a, b) => a.employer.localeCompare(b.employer));
  }
  async summary() { return summarize(await this.balances()); }
  async commit(draft, { confirmed = false } = {}) {
    if (confirmed !== true) throw new Error('Review and explicitly confirm the entry before saving.');
    if (!draft.id || typeof draft.id !== 'string' || !Number.isInteger(draft.baseRevision) || draft.baseRevision < 0) throw new Error('The draft identity is invalid.');
    if ((draft.targetId == null && draft.baseRevision !== 0) || (draft.targetId != null && (typeof draft.targetId !== 'string' || !draft.targetId || draft.baseRevision < 1))) throw new Error('The correction target is invalid.');
    const preview = previewDraft(draft);
    if (!preview.valid) throw new Error(Object.values(preview.errors).join(' '));
    const event = { eventId: draft.id, recordId: draft.targetId || draft.id, previousRevision: draft.baseRevision, revision: draft.baseRevision + 1, createdAt: this.now(), data: preview.record };
    const result = await this.store.append(event);
    const record = (await this.records()).find(item => item.id === result.event.recordId);
    return { record, duplicate: result.duplicate };
  }
  edit(record) {
    return newDraft({ targetId: record.id, baseRevision: record.revision, kind: record.kind, employer: record.employer, date: record.date, days: String(record.days100 / 100), rate: decimalRupees(record.ratePaise), received: decimalRupees(record.receivedPaise), note: record.note, transcript: record.transcript });
  }
  async statement(employer = '') {
    const records = (await this.records()).filter(record => !employer || employerKey(record.employer) === employerKey(employer));
    const cell = value => {
      let text = String(value);
      if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
      return `"${text.replaceAll('"', '""')}"`;
    };
    const rows = [
      ['PERSONAL RECORD: user-entered, not an official wage slip or verified proof'],
      ['Entry date', 'Employer label', 'Type', 'Days reported', 'Daily rate INR', 'Work recorded INR', 'Received INR', 'Revision', 'Note'],
      ...records.map(record => [record.date, record.employer, record.kind, record.kind === 'work' ? record.days100 / 100 : '', record.kind === 'work' ? decimalRupees(record.ratePaise) : '', decimalRupees(record.earnedPaise), decimalRupees(record.receivedPaise), record.revision, record.note]),
    ];
    return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
  }
  async backup() {
    const events = await this.store.read();
    validateJournal(events);
    return JSON.stringify({ format: FORMAT, exportedAt: this.now(), events }, null, 2);
  }
  close() { this.store.close?.(); }
}

export async function openNotebook({ name = STORAGE_NAME } = {}) {
  if (!globalThis.indexedDB) throw new Error('This browser cannot store the notebook. Nothing will be saved until storage is available.');
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    let settled = false;
    request.onupgradeneeded = () => { request.result.createObjectStore('events', { keyPath: 'eventId' }); };
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      settled = true;
      resolve(request.result);
    };
    request.onerror = () => { settled = true; reject(request.error || new Error('Browser storage could not open.')); };
    request.onblocked = () => { settled = true; reject(new Error('Another tab is blocking the notebook. Close it and try again.')); };
  });
  database.onversionchange = () => database.close();
  const notebook = new Notebook(new BrowserStore(database));
  await notebook.records();
  return notebook;
}
