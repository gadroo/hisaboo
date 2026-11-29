// BusinessBook: the single owner of business document identity.
//
// Callers (screens, voice, OCR, import) build drafts and ask for a preview. Only an explicit
// confirm(draft, { confirmed: true, digest }) writes, and it does so in ONE store transaction:
//   retry detection → stale-revision check → numbering → digest check → invariants → every write.
// Any failure leaves the journal exactly as it was. Nothing here touches the wage notebook.
import { sha256Text, canonical } from './sha256.js';
import { FORMAT, View, buildState, checkInvariants, validateEntry, validateNewEntry } from './journal.js';
import { newBizDraft, planDraft, editDraft } from './plan.js';

export { newBizDraft, editDraft };
export const BACKUP_FORMAT = 'hisaboo-backup-v1';
export const MAX_BACKUP_BYTES = 25 * 1024 * 1024;
const clone = value => JSON.parse(JSON.stringify(value));
const fail = message => { throw new Error(message); };
const firstMessage = plan => Object.values(plan.errors)[0] || 'The details are not valid.';

export const digestOfPlan = (plan, draftMeta = {}) => sha256Text(canonical({ ...draftMeta, entries: plan.entries.map(item => ({ docId: item.docId, kind: item.kind, status: item.status, suffix: item.suffix, reason: item.reason || '', data: { ...item.data, number: '' } })) }));

// Numbers come from the journal inside the transaction, so a failed confirm consumes none and a retry is stable.
// Serial arithmetic is checked (BigInt) in View.nextNumber: a full series throws before anything is issued.
function numberer(view) {
  const taken = new Map();
  return kind => {
    const offset = taken.get(kind) || 0;
    const number = view.nextNumber(kind, offset);
    taken.set(kind, offset + 1);
    return number;
  };
}

function finalize(plan, view, { opBase, now, fp }) {
  const next = numberer(view);
  return plan.entries.map(item => {
    const existing = view.get(item.docId);
    const revision = existing ? existing.latest.revision + 1 : 1;
    const data = clone(item.data);
    if ('number' in data) data.number = existing ? existing.revisions[0].data.number : (item.number || next(item.kind));
    const entry = { v: 1, opId: item.opId || (item.suffix ? `${opBase}:${item.suffix}` : opBase), docId: item.docId, kind: item.kind, revision, previousRevision: revision - 1, createdAt: now(), status: item.status, data, fp };
    if (item.reason) entry.reason = item.reason;
    return entry;
  });
}

function describeEffects(before, after, entries) {
  const stock = [];
  const seen = new Set();
  for (const entry of entries) {
    const ids = [entry.data.itemId, ...(entry.data.lines || []).filter(line => line.itemId && line.tracked).map(line => line.itemId)].filter(Boolean);
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const item = after.get(id);
      if (item && item.latest.data.tracked) stock.push({ itemId: id, name: item.latest.data.name, unit: item.latest.data.unit, beforeQty3: before.stock(id), afterQty3: after.stock(id) });
    }
  }
  const parties = [];
  for (const entry of entries) {
    const id = entry.data.partyId;
    if (!id || parties.some(item => item.partyId === id)) continue;
    parties.push({ partyId: id, name: entry.data.partyName, before: before.get(id) ? before.position(id) : null, after: after.position(id) });
  }
  return { stock, parties };
}

// Shared by preview and confirm. Returns a result object; never throws for user-fixable problems.
function prepare(draft, view, now, fpOverride = null) {
  const plan = planDraft(draft, view);
  if (!plan.valid) return { ...plan, blocking: [], valid: false, digest: null };
  const digest = digestOfPlan(plan, { kind: draft.kind, targetId: draft.targetId, baseRevision: draft.baseRevision });
  let final = [];
  const blocking = [];
  let after = null;
  try {
    final = finalize(plan, view, { opBase: draft.id, now, fp: fpOverride || digest });
    final.forEach(validateNewEntry);
    after = view.with(final);
    checkInvariants(view, after, final);
  } catch (error) { blocking.push(error.message); }
  return { ...plan, final, digest, blocking, valid: blocking.length === 0, effects: after && !blocking.length ? describeEffects(view, after, final) : null, nextNumbers: final.filter(entry => entry.status === 'active' && 'number' in entry.data).map(entry => ({ docId: entry.docId, kind: entry.kind, number: entry.data.number })) };
}

const resultOf = (view, opBase, duplicate) => {
  const entries = view.entries.filter(entry => entry.opId === opBase || entry.opId.startsWith(`${opBase}:`));
  return { duplicate, docs: entries.map(entry => ({ docId: entry.docId, kind: entry.kind, revision: entry.revision, status: entry.status, number: entry.data.number || '' })) };
};

export class BusinessBook {
  constructor(store, { now = () => new Date().toISOString() } = {}) { this.store = store; this.now = now; }

  async view() { return new View(await this.store.read()); } // a corrupt journal throws here: writes stay blocked, nothing is reset

  newDraft(kind, overrides) { return newBizDraft(kind, overrides); }
  async editDraft(docId) { return editDraft(await this.view(), docId); }

  async preview(draft) {
    const result = prepare(draft, await this.view(), this.now);
    const { final, ...rest } = result;
    return { ...rest, errors: result.errors || {} };
  }

  async confirm(draft, { confirmed = false, digest = '' } = {}) {
    if (confirmed !== true) fail('Review and explicitly confirm before saving.');
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) fail('Review the details first; saving needs the reviewed version.');
    return this.store.transact(entries => {
      const view = new View(entries);
      const prior = view.hasOp(draft.id);
      if (prior) {
        if (prior.fp !== digest) fail('This operation was already saved with different details. Start a new entry.');
        return { add: [], result: resultOf(view, draft.id, true) };
      }
      const prepared = prepare(draft, view, this.now, digest);
      if (!prepared.valid) fail(prepared.blocking[0] || firstMessage(prepared));
      if (prepared.digest !== digest) fail('The details changed after you reviewed them. Review again before saving.');
      return { add: prepared.final, result: resultOf(new View([...entries, ...prepared.final]), draft.id, false) };
    });
  }

  // ------------------------------------------------------------ batches (imports). Built by import.js from rows; one atomic unit.
  async previewBatch(batch) {
    const view = await this.view();
    return prepareBatch(batch, view, this.now);
  }
  // An import is confirmed against the book as it is INSIDE this transaction, never against the book the preview saw:
  //  1. the batch must be exactly what was previewed (digest of its own contents);
  //  2. if it was already applied, return that result (idempotent retry) or refuse if the contents differ;
  //  3. otherwise re-plan it against the current journal (batch.replan, supplied by the importer) and require the same
  //     result, so a party/item another tab created meanwhile cannot be duplicated. A batch without a replan must carry
  //     the `basis` fingerprint of the journal it was previewed against.
  async confirmBatch(batch, { confirmed = false, digest = '', basis = '' } = {}) {
    if (confirmed !== true) fail('Review and explicitly confirm before importing.');
    if (!/^[0-9a-f]{64}$/.test(String(digest))) fail('Review the import preview first.');
    return this.store.transact(entries => {
      const view = new View(entries);
      const own = batchDigest(batch);
      if (own !== digest) fail('The import changed after you reviewed it. Review again.');
      const prior = view.entries.find(entry => entry.opId.startsWith(`${batch.id}:`));
      if (prior) {
        if (prior.fp !== own) fail('This import was already applied with different contents.');
        return { add: [], result: { duplicate: true, count: view.entries.filter(entry => entry.opId === batch.id || entry.opId.startsWith(`${batch.id}:`)).length } };
      }
      const stale = 'Your book changed since you previewed this import (for example another tab added or changed a party or item). Nothing was imported. Review the import again.';
      if (typeof batch.replan === 'function') {
        const fresh = batch.replan(view);
        if (!fresh || fresh.id !== batch.id || batchDigest(fresh) !== own) fail(stale);
      } else if (!/^[0-9a-f]{64}$/.test(String(basis))) fail('Preview this import first; it has not been checked against your book.');
      else if (basis !== basisOf(view)) fail(stale);
      const prepared = prepareBatch(batch, view, this.now);
      if (!prepared.valid) fail(prepared.blocking[0] || 'The import is not valid.');
      return { add: prepared.final, result: { duplicate: false, count: prepared.final.length } };
    });
  }

  // ------------------------------------------------------------ backup / restore (envelope; idempotent)
  async backup() {
    const entries = await this.store.read();
    buildState(entries);
    const payload = { entries };
    return JSON.stringify({ format: BACKUP_FORMAT, exportedAt: this.now(), contexts: [{ name: 'business', format: FORMAT, entryCount: entries.length, sha256: sha256Text(canonical(payload)), payload }] }, null, 2);
  }
  async previewRestore(text) {
    const incoming = parseBackup(text);
    const view = await this.view();
    return planRestore(view, incoming);
  }
  async restore(text, { confirmed = false } = {}) {
    if (confirmed !== true) fail('Review and explicitly confirm before restoring.');
    const incoming = parseBackup(text);
    return this.store.transact(entries => {
      const view = new View(entries);
      const plan = planRestore(view, incoming);
      if (plan.conflicts.length) fail(`${plan.conflicts.length} entries conflict with what is already saved. Nothing was restored.`);
      // the merged journal must satisfy every domain invariant (allocations, roles, stock, unique numbers), not just chain shape
      if (plan.toAdd.length) checkInvariants(view, view.with(plan.toAdd), plan.toAdd);
      return { add: plan.toAdd, result: { added: plan.toAdd.length, skipped: plan.same, duplicate: plan.toAdd.length === 0 } };
    });
  }
  close() { this.store.close?.(); }
}

const batchDigest = batch => digestOfPlan({ entries: batch.entries }, { kind: 'batch', id: batch.id, ops: batch.entries.map(item => item.opId) });
// Fingerprint of the whole journal state a batch was previewed against (used when a batch cannot re-plan itself).
const basisOf = view => sha256Text(canonical(view.entries.map(entry => [entry.opId, entry.revision, entry.status])));

function prepareBatch(batch, view, now) {
  if (!batch.entries.length) return { valid: false, blocking: ['There is nothing to import.'], digest: null, basis: basisOf(view), final: [] };
  const digest = batchDigest(batch);
  const next = numberer(view);
  const ops = new Set(view.entries.map(entry => entry.opId));
  const docs = new Set(view.docs.keys());
  const final = [];
  const blocking = [];
  try {
    for (const item of batch.entries) {
      const entry = { v: 1, opId: item.opId, docId: item.docId, kind: item.kind, revision: 1, previousRevision: 0, createdAt: now(), status: 'active', data: clone(item.data), fp: digest };
      if ('number' in entry.data) entry.data.number = next(item.kind);
      if (ops.has(entry.opId) || docs.has(entry.docId)) fail('An imported record collides with one that already exists.');
      ops.add(entry.opId); docs.add(entry.docId);
      validateNewEntry(entry);
      final.push(entry);
    }
    checkInvariants(view, view.with(final), final); // later rows may rely on parties/items created earlier in the same batch
  } catch (error) { blocking.push(error.message); }
  return { valid: blocking.length === 0, blocking, digest, basis: basisOf(view), final, count: final.length, warnings: batch.warnings || [] };
}

export function parseBackup(text) {
  if (typeof text !== 'string') fail('Choose a backup file.');
  if (new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) fail('This file is larger than the 25 MB backup limit.');
  let data;
  try { data = JSON.parse(text); } catch { fail('This file is not valid JSON, so nothing was restored.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('This is not a hisaboo backup.');
  if (data.format === 'wage-notebook-v1') fail('This is a personal wage notebook export. It cannot be restored into the business book.');
  if (data.format !== BACKUP_FORMAT || !Array.isArray(data.contexts)) fail('This is not a hisaboo business backup.');
  const context = data.contexts.find(item => item && item.name === 'business');
  if (!context || context.format !== FORMAT || !context.payload || !Array.isArray(context.payload.entries)) fail('This backup has no business data in a supported format.');
  if (context.payload.entries.length > 200_000) fail('This backup has too many entries.');
  if (context.sha256 !== sha256Text(canonical({ entries: context.payload.entries }))) fail('The backup checksum does not match its contents. It may be damaged or edited; nothing was restored.');
  const entries = context.payload.entries.map(entry => {
    validateNewEntry(entry); // whitelists every key and enforces canonical document numbers: a recomputed checksum proves nothing about content
    return clone(entry);
  });
  buildState(entries); // revision chains and duplicates inside the file
  return entries;
}

function planRestore(view, incoming) {
  const existing = new Map(view.entries.map(entry => [entry.opId, entry]));
  const toAdd = []; const conflicts = []; let same = 0;
  for (const entry of incoming) {
    const have = existing.get(entry.opId);
    if (!have) { toAdd.push(entry); continue; }
    if (canonical(have) === canonical(entry)) same += 1; else conflicts.push(entry.opId);
  }
  return { toAdd, conflicts, same, total: incoming.length };
}
