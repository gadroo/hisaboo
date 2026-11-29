// Storage for the business journal. Both stores expose the same single primitive:
//
//   transact(fn)   fn(entries) runs SYNCHRONOUSLY on a fresh read of the whole journal and returns
//                  { add: [entries], result }. Every entry is written, or none is: a throw (or any
//                  storage error) aborts the whole transaction. Because the read, the checks and the
//                  writes share one transaction, two tabs cannot both spend the last unit of stock or
//                  both take the same document number.
//
// IndexedDB serialises readwrite transactions on the same database across tabs, which is what makes this safe.
export const BUSINESS_DB = 'hisaboo-business-v1';
const clone = value => JSON.parse(JSON.stringify(value));

export class MemoryBizStore {
  constructor(entries = []) { this.entries = clone(entries); this.faultAfterAdds = null; }
  async read() { return clone(this.entries); }
  async transact(fn) {
    const snapshot = clone(this.entries);
    const { add = [], result } = fn(snapshot);
    const next = [...this.entries];
    const keys = new Set(next.map(entry => entry.opId));
    add.forEach((entry, index) => {
      if (this.faultAfterAdds !== null && index >= this.faultAfterAdds) throw new Error('Injected storage failure.'); // nothing is applied yet
      if (keys.has(entry.opId)) throw new Error('This operation was already saved.');
      keys.add(entry.opId);
      next.push(clone(entry));
    });
    this.entries = next; // single swap: all or nothing
    return clone(result);
  }
  close() {}
}

export class IndexedBizStore {
  constructor(database) { this.database = database; this.faultAfterAdds = null; }
  read() {
    return new Promise((resolve, reject) => {
      const transaction = this.database.transaction('journal', 'readonly');
      const request = transaction.objectStore('journal').getAll();
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error || new Error('Cannot read the saved business book.'));
      transaction.onabort = () => reject(transaction.error || new Error('Reading the business book was interrupted.'));
    });
  }
  transact(fn) {
    return new Promise((resolve, reject) => {
      const transaction = this.database.transaction('journal', 'readwrite');
      const store = transaction.objectStore('journal');
      let result;
      let failure;
      const request = store.getAll();
      request.onsuccess = () => {
        try {
          const out = fn(request.result);
          result = out.result;
          (out.add || []).forEach((entry, index) => {
            if (this.faultAfterAdds !== null && index >= this.faultAfterAdds) throw new Error('Injected storage failure.');
            store.add(entry); // a duplicate opId raises a ConstraintError, which aborts everything
          });
        } catch (error) { failure = error; transaction.abort(); }
      };
      transaction.oncomplete = () => resolve(clone(result));
      transaction.onerror = () => reject(failure || transaction.error || new Error('Save failed. Your draft is still available.'));
      transaction.onabort = () => reject(failure || transaction.error || new Error('Save interrupted. Nothing was saved and your draft is still available.'));
    });
  }
  close() { this.database.close(); }
}

export async function openBusinessStore({ name = BUSINESS_DB } = {}) {
  if (!globalThis.indexedDB) throw new Error('This browser cannot store the business book. Nothing will be saved until storage is available.');
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    let settled = false;
    request.onupgradeneeded = () => { request.result.createObjectStore('journal', { keyPath: 'opId' }); };
    request.onsuccess = () => { if (settled) { request.result.close(); return; } settled = true; resolve(request.result); };
    request.onerror = () => { settled = true; reject(request.error || new Error('Browser storage could not open.')); };
    request.onblocked = () => { settled = true; reject(new Error('Another tab is blocking the business book. Close it and try again.')); };
  });
  database.onversionchange = () => database.close();
  return new IndexedBizStore(database);
}
