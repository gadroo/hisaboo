/* Run in an isolated browser tab on the local app. This uses simulated ASR
   callbacks and real DOM + IndexedDB. It does NOT test actual microphone audio. */
(() => {
  const report = { status: 'running', testType: 'real UI and IndexedDB; simulated speech events, not microphone capture', checks: [], createdRecordIds: [] };
  window.__wageUIVerification = report;
  const $ = id => document.getElementById(id);
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const check = (name, details = {}) => report.checks.push({ name, passed: true, ...details });
  const waitFor = predicate => new Promise((resolve, reject) => {
    let observer;
    let timer;
    const inspect = () => {
      try {
        if (predicate()) { observer?.disconnect(); clearTimeout(timer); resolve(); }
      } catch (error) { observer?.disconnect(); clearTimeout(timer); reject(error); }
    };
    observer = new MutationObserver(inspect);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    timer = setTimeout(() => { observer.disconnect(); reject(new Error('UI condition timed out')); }, 5000);
    inspect();
  });
  (async () => {
    await waitFor(() => $('voice-availability').textContent !== 'Voice options are being checked.');
    assert($('saved-count').textContent === '0 saved', 'Refusing to run over an existing notebook');
    assert(Boolean($('form-date').value), 'Entry date did not initialize');
    check('empty_start_and_initialized_date', { date: $('form-date').value });
    const { openNotebook } = await import('/core.js');
    const notebook = await openNotebook();
    window.__wageTestRecognizers = [];
    class SimulatedRecognition {
      constructor() { window.__wageTestRecognizers.push(this); }
      start() { this.onstart?.(); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    window.SpeechRecognition = SimulatedRecognition;
    window.webkitSpeechRecognition = SimulatedRecognition;
    assert($('voice-output').value === 'off', 'Spoken replies must be off by default');
    check('spoken_replies_off_by_default');
    $('voice-consent').checked = false;
    $('mic').click();
    assert(window.__wageTestRecognizers.length === 0, 'Recording started without privacy acknowledgement');
    check('privacy_notice_gate');
    $('voice-consent').checked = true;
    const say = async text => {
      await waitFor(() => !$('mic').disabled && !$('mic').hidden);
      $('mic').click();
      const recognizer = window.__wageTestRecognizers.at(-1);
      assert(recognizer, 'Recognizer was not created');
      recognizer.onresult({ results: [Object.assign([{ transcript: text }], { isFinal: true })] });
      return recognizer;
    };
    const set = (id, value) => { $(id).value = value; $(id).dispatchEvent(new Event('input', { bubbles: true })); };
    const article = name => [...document.querySelectorAll('.record')].find(element => element.querySelector('.record-name').textContent === name);

    await say('Ramesh ke yahan teen din kaam kiya, saat sau roz.');
    await waitFor(() => $('assistant-response').textContent.includes('कितने रुपये मिले'));
    assert($('form-received').value === '' && $('review-panel').hidden && $('saved-count').textContent === '0 saved', 'Missing payment was guessed');
    check('missing_receipt_gets_one_voice_question_not_a_guessed_zero');
    await say('एक हजार');
    await waitFor(() => !$('review-panel').hidden);
    assert($('form-employer').value === 'Ramesh' && $('form-days').value === '3' && $('form-rate').value === '700' && $('form-received').value === '1000', 'Parsed fields differ');
    assert($('saved-count').textContent === '0 saved', 'Saved before permission');
    check('spoken_entry_builds_review_without_saving');

    set('form-received', '1100');
    assert($('review-panel').hidden && $('confirm').disabled, 'Field edit did not invalidate review');
    $('confirm').click();
    assert((await notebook.records()).length === 0, 'Disabled confirmation saved edited fields');
    set('form-received', '1000');
    $('review').click();
    await waitFor(() => !$('review-panel').hidden);
    check('editing_requires_fresh_review');

    const firstRecognizer = await say('haan');
    await waitFor(() => $('saved-count').textContent === '1 saved' && !$('mic').disabled);
    firstRecognizer.onresult({ results: [Object.assign([{ transcript: 'haan' }], { isFinal: true })] });
    assert($('balance-net').textContent === '₹1,100', 'First balance incorrect');
    assert((await notebook.records()).length === 1, 'Repeated callback duplicated save');
    check('spoken_confirmation_saves_once', { recordedNet: $('balance-net').textContent });

    await say('Suresh ke yahan do din kaam kiya, paanch sau roz. Kuch nahi mile.');
    await waitFor(() => !$('review-panel').hidden && $('form-employer').value === 'Suresh');
    await say('Nahi, 500 nahi, 700 roz.');
    await waitFor(() => !$('review-panel').hidden && $('form-rate').value === '700');
    assert($('form-days').value === '2' && $('form-received').value === '0', 'Unsaved correction changed unrelated fields');
    assert((await notebook.records()).length === 1, 'Unsaved correction was committed');
    check('unsaved_draft_correction_is_reviewed');
    await say('हाँ');
    await waitFor(() => $('saved-count').textContent === '2 saved' && !$('mic').disabled);
    assert($('balance-net').textContent === '₹1,400', 'Second employer balance incorrect');
    check('second_employer_is_separate');

    await say('Ramesh se kitna lena baaki hai?');
    await waitFor(() => $('employer-filter').value === 'Ramesh');
    assert($('query-response').textContent.includes('₹1,100'), 'Named balance query failed');
    check('named_balance_query_uses_saved_records');

    article('Ramesh').querySelector('button').click();
    await say('Nahi, 1000 nahi, 1200 mile the.');
    await waitFor(() => !$('review-panel').hidden && $('form-received').value === '1200');
    assert($('balance-net').textContent === '₹1,100', 'Correction saved before permission');
    await say('haan');
    await waitFor(() => $('balance-net').textContent === '₹900' && !$('mic').disabled);
    assert($('saved-count').textContent === '2 saved', 'Correction created a new logical record');
    const employerBalances = await notebook.balances();
    assert(employerBalances.find(item => item.employer === 'Suresh').netPaise === 140000, 'Correction changed another employer');
    check('targeted_correction_needs_confirmation_and_preserves_other_employer');

    article('Ramesh').querySelectorAll('button')[1].click();
    await waitFor(() => $('history-list').children.length === 2);
    assert($('history-list').textContent.includes('₹1,000') && $('history-list').textContent.includes('₹1,200'), 'Visible history omits changed receipt');
    check('visible_history_shows_original_and_corrected_values');

    await say('Mohan se kitna lena baaki hai?');
    await waitFor(() => $('status').textContent.includes('किसका हिसाब'));
    assert((await notebook.records()).length === 2 && ![...$('employer-filter').options].some(option => option.value === 'Mohan'), 'Unknown employer was fabricated');
    check('unknown_employer_is_not_fabricated');

    await say('रमेश के यहाँ तीन दिन काम किया, सात सौ रोज। आज एक हजार मिले।');
    await waitFor(() => !$('review-panel').hidden && $('form-employer').value === 'रमेश');
    await say('हाँ');
    await waitFor(() => $('saved-count').textContent === '3 saved' && !$('mic').disabled);
    assert((await notebook.balances()).length === 3, 'Hindi and Latin identities were silently merged');
    check('devanagari_input_and_distinct_identity');

    $('mic').click();
    window.__wageTestRecognizers.at(-1).onerror({ error: 'not-allowed' });
    assert($('status').textContent.includes('permission'), 'Permission failure not explained');
    assert((await notebook.records()).length === 3, 'Permission failure changed the ledger');
    check('simulated_permission_failure_is_non_destructive');

    const csv = await notebook.statement('Ramesh');
    assert(csv.includes('1200.00') && csv.includes('PERSONAL RECORD'), 'Statement is incorrect');
    const backup = JSON.parse(await notebook.backup());
    assert(backup.events.length === 4, 'Backup omits revision history');
    check('statement_and_journal_export_content');
    const saved = await notebook.records();
    report.createdRecordIds = saved.map(record => record.id);
    report.expectedRecords = saved.map(record => ({ id: record.id, employer: record.employer, receivedPaise: record.receivedPaise }));
    notebook.close();
    report.status = 'passed';
    report.passed = report.checks.length;
  })().catch(error => { report.status = 'failed'; report.error = error.message; });
  return { started: true, note: 'Read window.__wageUIVerification for the completed result. This is not a real microphone test.' };
})()
