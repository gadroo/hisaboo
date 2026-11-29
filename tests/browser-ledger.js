/* Evaluate in a browser at the local app origin. Uses a unique disposable
   IndexedDB database, never the personal notebook. No audio is captured. */
(async () => {
  const { openNotebook, newDraft } = await import('/core.js');
  const name = `wage-verification-${crypto.randomUUID()}`;
  const connections = [];
  const checks = [];
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const open = async () => { const notebook = await openNotebook({ name }); connections.push(notebook); return notebook; };
  let report;
  try {
    const first = await open();
    const second = await open();
    const draft = newDraft({ employer: 'Test employer', days: '3', rate: '700', received: '1000' });
    const results = await Promise.all([
      first.commit(structuredClone(draft), { confirmed: true }),
      second.commit(structuredClone(draft), { confirmed: true }),
    ]);
    assert((await first.records()).length === 1 && results.filter(result => result.duplicate).length === 1, 'Concurrent confirmation duplicated the entry');
    checks.push({ name: 'concurrent_duplicate_confirmation_is_atomic', passed: true });
    const [record] = await first.records();
    const edit = first.edit(record);
    const stale = second.edit(record);
    edit.received = '1200';
    stale.received = '1300';
    await first.commit(edit, { confirmed: true });
    let rejected = false;
    try { await second.commit(stale, { confirmed: true }); }
    catch (error) { rejected = /another tab/.test(error.message); }
    assert(rejected, 'Stale correction was not rejected');
    checks.push({ name: 'stale_cross_connection_correction_is_rejected', passed: true });
    assert((await first.history(record.id)).length === 2 && (await first.balances())[0].netPaise === 90000, 'Correction history or balance is incorrect');
    checks.push({ name: 'only_latest_revision_contributes_to_balance', passed: true });
    first.close(); second.close();
    const reopened = await open();
    assert((await reopened.records())[0].receivedPaise === 120000 && (await reopened.history(record.id)).length === 2, 'Persistence failed after closing both connections');
    checks.push({ name: 'reopening_restores_confirmed_history', passed: true });
    const statement = await reopened.statement('Test employer');
    assert(statement.includes('PERSONAL RECORD') && statement.includes('"1200.00"') && !statement.includes('"1000.00"'), 'Statement includes a superseded receipt');
    assert(JSON.parse(await reopened.backup()).events.length === 2, 'Journal export lost history');
    checks.push({ name: 'statement_and_journal_have_distinct_correct_semantics', passed: true });
    report = { status: 'passed', testType: 'actual IndexedDB, separate disposable database; no microphone capture', passed: checks.length, checks };
  } catch (error) {
    report = { status: 'failed', checks, error: error.message };
  } finally {
    connections.forEach(notebook => notebook.close());
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = resolve;
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Disposable verification database cleanup is blocked'));
    });
  }
  return report;
})()
