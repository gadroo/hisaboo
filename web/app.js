import { newDraft, previewDraft, openNotebook, formatMoney, spokenMoney, numberWords } from './core.js';
import { SpeechController } from './speech.js';
import { HostedVoice } from './voice-client.js';
import { HostedRecorder } from './recorder.js';
import { loadVoicePref, saveVoicePref } from './voice-pref.js';
import { wageVoiceCopy } from './wage-voice-text.js';

const $ = id => document.getElementById(id);
const controls = {
  transcript: $('transcript'), employer: $('form-employer'), kind: $('form-kind'), date: $('form-date'),
  days: $('form-days'), rate: $('form-rate'), received: $('form-received'), note: $('form-note'),
};
const formKeys = ['employer', 'kind', 'date', 'days', 'rate', 'received', 'note', 'transcript'];
let notebook;
let draft = newDraft();
let reviewedSnapshot = null;
let saving = false;
let records = [];
let balances = [];
let parser = null;
let speech;
let statusTimer;
let pendingField = null;
let recorder;
let hosted;
let hostedStatus = { configured: false, candidates: [] };
let summary = null;
const auditioned = new Set();
const SAMPLE_TEXT = {
  'hi-IN': 'नमस्ते, यह आवाज़ का एक छोटा नमूना है। इसमें आपका कोई हिसाब नहीं है।',
  'en-IN': 'Hello, this is a short voice sample. It contains none of your records.',
};
const DRAFT_STATES = {
  empty: 'खाली · No draft', draft: 'Unsaved draft · अभी save नहीं', reviewed: 'Reviewed · save के लिए तैयार', saving: 'Saving… · सेव हो रहा है',
  saved: 'Saved · सेव हो गई', cancelled: 'Cancelled · रद्द, कुछ save नहीं', failed: 'Not saved · सेव नहीं हुई',
};
function setDraftState(state) {
  $('draft-state').dataset.state = state;
  $('draft-state').textContent = DRAFT_STATES[state];
}
function hasDraftContent() {
  return Boolean(controls.employer.value.trim() || controls.days.value || controls.rate.value || controls.received.value || controls.note.value.trim() || controls.transcript.value.trim());
}

const currentSnapshot = () => JSON.stringify({ ...draft, ...Object.fromEntries(formKeys.map(key => [key, controls[key].value])) });
function announce(message, assertive = false) {
  $('status').textContent = message;
  $('assistant-response').textContent = message;
  $('status').classList.add('show');
  $('messages').textContent = assertive ? message : '';
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => $('status').classList.remove('show'), 4600);
}
function setReviewValid(valid) {
  reviewedSnapshot = valid ? currentSnapshot() : null;
  $('review-panel').hidden = !valid;
  $('confirm').disabled = !valid || saving;
  if (saving) return;
  if (valid) setDraftState('reviewed');
  else if ($('draft-state').dataset.state === 'reviewed') setDraftState('draft');
}
function readControls() {
  draft = { ...draft, ...Object.fromEntries(formKeys.map(key => [key, controls[key].value])) };
  return draft;
}
function invalidateReview() {
  speech?.stop();
  recorder?.cancel();
  pendingField = null;
  readControls();
  setReviewValid(false);
  setDraftState(hasDraftContent() ? 'draft' : 'empty');
  clearErrors();
}
function clearErrors() {
  document.querySelectorAll('[data-error]').forEach(node => { node.textContent = ''; });
}
function renderErrors(errors) {
  clearErrors();
  for (const [key, message] of Object.entries(errors)) {
    const node = document.querySelector(`[data-error="${key}"]`);
    if (node) node.textContent = message;
  }
}
function syncForm() {
  for (const key of formKeys) controls[key].value = draft[key] ?? '';
  $('work-fields').hidden = draft.kind === 'payment';
  $('edit-context').hidden = !draft.targetId;
  $('edit-context').textContent = draft.targetId ? `आप entry #${draft.targetId.slice(0, 8)} · revision ${draft.baseRevision} को सुधार रहे हैं. पुरानी revision history में रहेगी.` : '';
  setReviewValid(false);
  clearErrors();
}
function prettyDate(iso) {
  const date = new Date(`${iso}T12:00:00`);
  return Number.isNaN(date.getTime()) ? iso : new Intl.DateTimeFormat(document.documentElement.lang || 'hi-IN', { day: 'numeric', month: 'short', year: 'numeric' }).format(date);
}
function safeText(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
function renderRecords() {
  const list = $('records-list');
  list.replaceChildren();
  $('saved-count').textContent = `${records.length} saved`;
  if (!records.length) {
    list.append(safeText('p', 'अभी कोई entry नहीं. आपकी notebook खाली है—जब तैयार हों, ऊपर से शुरू करें.', 'empty-state'));
    $('employer-filter').replaceChildren(new Option('Employer चुनें', ''));
    $('download').disabled = true;
    renderBalance();
    return;
  }
  records.forEach(record => {
    const article = document.createElement('article');
    article.className = 'record';
    const top = document.createElement('div'); top.className = 'record-top';
    top.append(safeText('h3', record.employer, 'record-name'), safeText('time', prettyDate(record.date), 'record-date'));
    const details = record.kind === 'work'
      ? `${record.days100 / 100} दिन × ${formatMoney(record.ratePaise)} = ${formatMoney(record.earnedPaise)} · मिले ${formatMoney(record.receivedPaise)}`
      : `मिले ${formatMoney(record.receivedPaise)}`;
    const actions = document.createElement('div'); actions.className = 'record-actions';
    const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = `सुधारें · Edit · r${record.revision}`;
    edit.addEventListener('click', () => beginEdit(record));
    const history = document.createElement('button'); history.type = 'button'; history.textContent = 'History';
    history.addEventListener('click', () => showHistory(record));
    actions.append(edit, history);
    article.append(top, safeText('p', details, 'record-detail'), actions);
    list.append(article);
  });
  const selected = $('employer-filter').value;
  const options = [new Option('Employer चुनें', ''), ...balances.map(balance => new Option(balance.employer, balance.employer))];
  $('employer-filter').replaceChildren(...options);
  if (options.some(option => option.value === selected)) $('employer-filter').value = selected;
  if (!$('employer-filter').value && balances.length === 1) $('employer-filter').value = balances[0].employer;
  $('download').disabled = false;
  renderBalance();
}
function renderBalance() {
  const employer = $('employer-filter').value;
  const balance = balances.find(item => item.employer === employer);
  if (!balance) {
    ['balance-earned', 'balance-received', 'balance-net'].forEach(id => { $(id).textContent = '—'; });
    $('balance-label').textContent = 'बाकी · Remaining';
    $('query-response').textContent = employer ? 'इस exact employer label के लिए कोई saved balance नहीं मिला.' : 'किसी employer को चुनें. खाली notebook में कोई balance नहीं है.';
    return;
  }
  $('balance-earned').textContent = formatMoney(balance.earnedPaise);
  $('balance-received').textContent = formatMoney(balance.receivedPaise);
  $('balance-net').textContent = formatMoney(Math.abs(balance.netPaise));
  $('balance-label').textContent = balance.netPaise < 0 ? 'ज़्यादा मिले · Advance / extra received' : 'बाकी · Remaining';
  $('query-response').textContent = balance.netPaise < 0
    ? `${employer}: saved entries में ${formatMoney(Math.abs(balance.netPaise))} ज़्यादा मिले हैं. इसे आप पर कर्ज़ नहीं माना गया है.`
    : `${employer}: saved entries के हिसाब से ${formatMoney(balance.netPaise)} बाकी दिखते हैं. यह सिर्फ़ personal notebook हिसाब है.`;
}
function renderReview(preview) {
  const record = preview.record;
  const rows = [
    ['Employer', record.employer], ['Entry date', prettyDate(record.date)], ['Entry type', record.kind === 'work' ? 'काम · Work' : 'मिले पैसे · Payment'],
  ];
  if (record.kind === 'work') rows.push(['दिन × रोज़ rate', `${record.days100 / 100} × ${formatMoney(record.ratePaise)}`], ['काम का हिसाब', formatMoney(record.earnedPaise)]);
  rows.push(['मिले पैसे', formatMoney(record.receivedPaise)]);
  if (record.note) rows.push(['Note', record.note]);
  const summary = $('review-summary'); summary.replaceChildren();
  rows.forEach(([label, value]) => { const row = document.createElement('div'); row.append(safeText('span', label), safeText('strong', value)); summary.append(row); });
  if (draft.targetId) summary.prepend(safeText('div', `यह saved entry #${draft.targetId.slice(0,8)} की revision ${draft.baseRevision + 1} होगी.`, 'edit-context'));
  setReviewValid(true);
  $('review-panel').hidden = false;
  $('review-panel').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function renderSummary() {
  const empty = !summary || summary.entries === 0;
  $('sum-earned').textContent = empty ? '—' : formatMoney(summary.earnedPaise);
  $('sum-received').textContent = empty ? '—' : formatMoney(summary.receivedPaise);
  $('sum-pending').textContent = empty ? '—' : formatMoney(summary.pendingPaise);
  $('sum-advance').textContent = empty ? '—' : formatMoney(summary.advancePaise);
  $('advance-tile').hidden = empty || summary.advancePaise === 0;
  $('glance-note').textContent = empty
    ? 'अभी कोई saved entry नहीं, इसलिए कोई रकम नहीं. Nothing is shown until you save an entry.'
    : `${summary.entries} saved ${summary.entries === 1 ? 'entry' : 'entries'}, ${summary.accounts} employer ${summary.accounts === 1 ? 'account' : 'accounts'}. हर employer का हिसाब अलग गिना गया है; एक का ज़्यादा दिया दूसरे के बाकी से नहीं काटा जाता.`;
}
async function refresh() {
  records = await notebook.records();
  balances = await notebook.balances();
  summary = await notebook.summary();
  renderRecords();
  renderSummary();
}
function beginEdit(record) {
  if (reviewedSnapshot && reviewedSnapshot !== currentSnapshot()) setReviewValid(false);
  draft = notebook.edit(record);
  syncForm();
  setDraftState('draft');
  $('cancel').hidden = false;
  $('details-title').textContent = 'Saved entry सुधारें';
  $('form-employer').focus();
  announce(`${record.employer} की revision ${record.revision + 1} के लिए edit खुला है. Save से पहले review करें.`);
}
async function showHistory(record) {
  try {
    const history = await notebook.history(record.id);
    const list = $('history-list'); list.replaceChildren();
    history.forEach(event => {
      const li = document.createElement('li');
      const date = new Date(event.createdAt).toLocaleString(document.documentElement.lang || 'hi-IN');
      li.textContent = `Revision ${event.revision} · ${date} · ${event.data.employer} · काम ${formatMoney(event.data.earnedPaise)} · मिले ${formatMoney(event.data.receivedPaise)}`;
      list.append(li);
    });
    $('history-title').textContent = `${record.employer} · Entry history`;
    $('history-section').hidden = false;
    $('history-section').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (error) { announce(error.message, true); }
}
function renderParserResult(result, source, { append = false } = {}) {
  if (!result || typeof result !== 'object') { announce('बात समझने में दिक्कत हुई. नीचे details खुद भरें.', true); return; }
  if (result.intent === 'balance') {
    const matched = balances.find(item => item.employer === result.employer);
    if (matched) { $('employer-filter').value = matched.employer; renderBalance(); }
    else $('query-response').textContent = result.employer ? `“${result.employer}” के लिए exact saved match नहीं मिला. Employer चुनकर हिसाब देखें.` : 'किस employer का हिसाब चाहिए? कोई saved entry चुनें.';
    announce($('query-response').textContent);
    return;
  }
  if (result.intent === 'correction' && !draft.targetId && !draft.days && !draft.rate && draft.received === '') {
    announce('Correction के लिए पहले Saved entries में सही entry पर Edit दबाएँ. कोई entry अपने-आप नहीं बदली.', true);
    return;
  }
  if (!['entry', 'correction'].includes(result.intent)) {
    const warning = result.warnings?.[0] || 'यह बात अभी समझ नहीं आई. आप नीचे details खुद भर सकते हैं.';
    announce(warning, true);
    return;
  }
  const patch = result.patch && typeof result.patch === 'object' ? result.patch : {};
  for (const key of formKeys) if (Object.hasOwn(patch, key) && typeof patch[key] === 'string') controls[key].value = patch[key];
  if (typeof result.employer === 'string' && !Object.hasOwn(patch, 'employer') && !draft.employer) controls.employer.value = result.employer;
  controls.transcript.value = (append || result.intent === 'correction') && controls.transcript.value && controls.transcript.value !== source
    ? `${controls.transcript.value}\n${source}` : source;
  readControls();
  $('work-fields').hidden = draft.kind === 'payment';
  setReviewValid(false);
  setDraftState('draft');
  const warnings = Array.isArray(result.warnings) ? result.warnings.filter(item => typeof item === 'string') : [];
  if (warnings.length) announce(warnings.join(' '), true);
  else announce('Details draft में रखे हैं. हर field जाँचें, फिर Review दबाएँ. अभी कुछ save नहीं हुआ.');
  if (draft.kind === 'work' && draft.received === '') {
    document.querySelector('[data-error="received"]').textContent = 'मिले पैसे साफ़ दर्ज करें; नहीं मिले तो 0 लिखें. हम अनुमान नहीं लगाते.';
  }
  $('form-employer').focus({ preventScroll: true });
}
function isHindi() { return $('language').value.startsWith('hi'); }
async function respond(message, { fromVoice = false, spoken = message } = {}) {
  announce(message);
  if (fromVoice && speech && speech.speechMode !== 'off') {
    try { await speech.speak(spoken); }
    catch { $('voice-availability').textContent = 'Spoken reply could not play. The response is shown above.'; }
  }
}
function spokenDate(iso) {
  const [year, month, day] = iso.split('-').map(Number);
  const language = $('language').value;
  const monthName = new Intl.DateTimeFormat(language, { month: 'long' }).format(new Date(year, month - 1, 15));
  return `${numberWords(day, language)} ${monthName} ${numberWords(year, language)}`;
}
function readback(record) {
  const language = $('language').value;
  const days = record.days100 / 100;
  let dayWords = numberWords(Math.floor(days), language);
  if (days % 1) dayWords = isHindi() ? `${dayWords} और आधा` : `${dayWords} and a half`;
  if (isHindi() && days === 0.5) dayWords = 'आधा';
  if (isHindi() && days === 1.5) dayWords = 'डेढ़';
  if (isHindi() && days === 2.5) dayWords = 'ढाई';
  const money = value => spokenMoney(value, language);
  if (isHindi()) {
    const details = record.kind === 'work' ? `${dayWords} दिन, ${money(record.ratePaise)} रोज, ` : '';
    return `${record.employer}, ${details}${money(record.receivedPaise)} मिले, नोट की तारीख ${spokenDate(record.date)}। क्या इसे सेव करूँ?`;
  }
  const details = record.kind === 'work' ? `${dayWords} days at ${money(record.ratePaise)} per day, ` : '';
  return `${record.employer}, ${details}${money(record.receivedPaise)} received, notebook entry dated ${spokenDate(record.date)}. Shall I save this?`;
}
function balanceReply(balance) {
  const amount = spokenMoney(Math.abs(balance.netPaise), $('language').value);
  if (isHindi()) return balance.netPaise < 0
    ? `${balance.employer} के लिए दर्ज हिसाब में ${amount} ज्यादा मिले हैं। यह सिर्फ आपकी नोटबुक का हिसाब है।`
    : `${balance.employer} के लिए दर्ज हिसाब में ${amount} बाकी दिखते हैं। यह सिर्फ आपकी नोटबुक का हिसाब है।`;
  return `${balance.employer} has ${amount} ${balance.netPaise < 0 ? 'extra received' : 'remaining'} in your recorded entries. This is your personal notebook balance.`;
}
function missingQuestion(field) {
  const hindi = { employer: 'किसके यहाँ काम किया या किससे पैसे मिले?', kind: 'काम दर्ज करना है या मिले पैसे?', date: 'इस नोट की तारीख क्या है? तारीख नीचे भी चुन सकते हैं।', days: 'कितने दिन काम किया?', rate: 'रोज का कितना रेट तय था?', received: 'कितने रुपये मिले? नहीं मिले तो शून्य बोलें।', note: 'नोट को थोड़ा छोटा करेंगे?', transcript: 'एक बार में एक काम या भुगतान बताएँगे?' };
  const english = { employer: 'Who was the work or payment with?', kind: 'Are you recording work or a payment?', date: 'What is the date of this notebook entry? You can select it below.', days: 'How many days did you work?', rate: 'What was the agreed daily rate?', received: 'How many rupees did you receive? Say zero if none.', note: 'Can you shorten the note?', transcript: 'Can you describe one work entry or payment at a time?' };
  return (isHindi() ? hindi : english)[field] || 'Please check the highlighted field.';
}
async function interpretTranscript({ text: suppliedText, fromVoice = false } = {}) {
  if (saving) return;
  const text = (suppliedText ?? controls.transcript.value).trim();
  if (!text) { announce('पहले अपनी बात लिखें या mic से बोलें.', true); controls.transcript.focus(); return; }
  if (!parser) { announce('भाषा से details निकालना उपलब्ध नहीं है. नीचे form भर सकते हैं; अभी कुछ save नहीं हुआ.', true); return; }
  readControls();
  try {
    let result = parser.interpret(text, { draft, employers: balances.map(item => item.employer) });
    const normalized = parser.normalizeNumbers(text).trim();
    if (pendingField && ['days', 'rate', 'received'].includes(pendingField) && /^\d+(?:\.\d{1,2})?$/.test(normalized)) {
      result = { intent: draft.targetId ? 'correction' : 'entry', patch: { [pendingField]: normalized }, employer: '', warnings: [] };
    } else if (pendingField === 'employer' && result.intent === 'unknown' && /^[\p{L}][\p{L}\p{M}\d .'-]{1,79}$/u.test(text) && !/\b(?:and|aur)\b|और/iu.test(text)) {
      result = { intent: draft.targetId ? 'correction' : 'entry', patch: { employer: text }, employer: '', warnings: [] };
    } else if (pendingField === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
      result = { intent: draft.targetId ? 'correction' : 'entry', patch: { date: normalized }, employer: '', warnings: [] };
    }
    if (result.intent === 'confirm') {
      await saveReviewed({ fromVoice });
      return;
    }
    if (result.intent === 'cancel') {
      setReviewValid(false);
      pendingField = null;
      await respond(isHindi() ? 'सेव नहीं किया। Draft यहीं है, details सुधार सकते हैं।' : 'Not saved. Your draft is still here for corrections.', { fromVoice });
      return;
    }
    if (result.intent === 'discard') {
      discardDraft();
      await respond(isHindi() ? 'अनसेव्ड draft हटा दिया। सेव की हुई entries नहीं बदलीं।' : 'Unsaved draft cleared. Saved entries were not changed.', { fromVoice });
      return;
    }
    if (result.intent === 'target') {
      const matches = records.filter(record => !result.employer || record.employer === result.employer);
      if (result.employer && matches.length === 1) {
        beginEdit(matches[0]);
        await respond(isHindi() ? `${matches[0].employer} की entry सुधारने के लिए खुली है। नई बात बोलें, फिर पहले जाँचें।` : `Editing the saved ${matches[0].employer} entry. Say the correction, then review before saving.`, { fromVoice });
      } else {
        await respond(isHindi() ? 'कौन सी saved entry सुधारनी है? सूची में उसके Edit पर दबाएँ।' : 'Which saved entry? Press Edit on it in the list. Nothing was changed.', { fromVoice });
      }
      return;
    }
    if (result.intent === 'balance') {
      renderParserResult(result, text);
      const balance = balances.find(item => item.employer === result.employer);
      await respond(balance ? $('query-response').textContent : isHindi() ? 'किसका हिसाब देखना है? नीचे नाम चुनें।' : 'Whose balance do you need? Choose a name below.', { fromVoice, spoken: balance ? balanceReply(balance) : isHindi() ? 'किसका हिसाब देखना है?' : 'Whose balance do you need?' });
      return;
    }
    const hasActiveDraft = draft.targetId || draft.days || draft.rate || draft.received !== '';
    if (result.intent === 'correction' && !hasActiveDraft) {
      await respond(isHindi() ? 'कौन सी saved entry सुधारनी है? पहले उस entry पर Edit दबाएँ।' : 'Which saved entry should be corrected? Choose its Edit button first.', { fromVoice });
      return;
    }
    renderParserResult(result, text, { append: fromVoice });
    if (!['entry', 'correction'].includes(result.intent) || result.warnings?.length) {
      setReviewValid(false);
      return;
    }
    const preview = previewDraft(readControls());
    if (preview.valid && fromVoice) {
      pendingField = null;
      renderReview(preview);
      await respond(isHindi() ? 'Details नीचे हैं। सही हैं तो “हाँ” बोलें या Confirm save दबाएँ।' : 'The details are below. Say yes or press Confirm save if they are correct.', { fromVoice, spoken: readback(preview.record) });
    } else if (!preview.valid && fromVoice) {
      pendingField = Object.keys(preview.errors)[0];
      renderErrors(preview.errors);
      await respond(missingQuestion(pendingField), { fromVoice });
    }
  } catch (error) { announce(`समझने में दिक्कत हुई: ${error.message}. Draft यहीं है.`, true); }
}
function discardDraft() {
  speech?.stop(); recorder?.cancel();
  controls.transcript.value = '';
  draft = newDraft(); pendingField = null; syncForm();
  $('cancel').hidden = true; $('details-title').textContent = 'आपके बताए हुए details';
  setDraftState('cancelled');
}
function downloadFile(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url; link.download = name;
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function init() {
  syncForm();
  try { notebook = await openNotebook(); await refresh(); }
  catch (error) {
    notebook = null;
    $('download').disabled = true; $('backup').disabled = true;
    announce(`Notebook storage नहीं खुली. कुछ भी save नहीं होगा: ${error.message}`, true);
  }
  try { parser = await import('./parser.js'); }
  catch { parser = null; }
  hosted = new HostedVoice();
  speech = new SpeechController({
    language: $('language').value,
    speechMode: 'off',
    hosted,
    onTranscript: text => { interpretTranscript({ text, fromVoice: true }); },
    onInterim: text => { $('interim').textContent = text ? `सुन रहे हैं… ${text}` : ''; },
    onState: renderCaptureUI,
    onError: (code, message) => {
      if (code === 'provider_not_active') providerChanged('tts', message);
      else if (code === 'voice-unavailable') $('voice-availability').textContent = 'Matching browser voice unavailable. The full reply is shown above.';
      else announce(message, true);
    },
    onVoices: () => renderVoiceAvailability(),
  });
  recorder = new HostedRecorder({
    onState: renderCaptureUI,
    onTranscript: text => { $('interim').textContent = ''; interpretTranscript({ text, fromVoice: true }); },
    onError: (code, message) => { if (code === 'provider_not_active') providerChanged('stt', message); else announce(message, true); },
  });
  recorder.setLanguage($('language').value);
  hostedStatus = await hosted.status();
  populateHostedVoices();
  applyInputMode();
  renderVoiceAvailability();
  renderCaptureUI();
  setDraftState('empty');
}

// ---------------------------------------------------------------- capture + voice settings
function renderCaptureUI() {
  const recState = recorder?.state || 'idle';
  const speechState = speech?.state || 'idle';
  const recording = recState === 'recording';
  const busy = recState === 'requesting' || recState === 'uploading';
  const listening = speechState === 'listening';
  const talking = speechState === 'speaking' || speechState === 'preparing';
  $('mic').hidden = recording || busy || listening || talking;
  $('stop').hidden = !(recording || listening || talking);
  $('stop').textContent = recording ? 'पूरा हुआ, भेजें · Finish' : talking ? 'जवाब रोकें · Stop reply' : 'रोकें · Stop';
  $('discard-recording').hidden = !(recording || busy);
  $('mic').setAttribute('aria-pressed', String(recording || listening));
  $('capture-state').textContent = {
    requesting: 'Microphone की अनुमति का इंतज़ार… आपके browser का सवाल देखें.',
    recording: 'रिकॉर्ड हो रहा है… 0:00 · अधिकतम 0:25. Recording is live; it is sent only after you finish.',
    uploading: wageVoiceCopy(hostedStatus, 'hosted').uploading,
  }[recState] || (listening ? 'Browser सुन रहा है… Browser recognition is listening.' : talking ? 'जवाब बोला जा रहा है… Speaking your reply.' : '');
  clearInterval(recordingClock);
  if (recording) {
    const started = Date.now();
    const tick = () => {
      const seconds = Math.min(25, Math.floor((Date.now() - started) / 1000));
      $('capture-state').textContent = `रिकॉर्ड हो रहा है… 0:${String(seconds).padStart(2, '0')} · अधिकतम 0:25. Live recording; it is sent only after you finish.`;
    };
    recordingClock = setInterval(tick, 500);
  }
}
let recordingClock = null;

function inputMode() { return $('input-mode').value; }
function applyInputMode() {
  const hostedOption = $('input-mode').querySelector('option[value="hosted"]');
  const hostedReady = Boolean(hostedStatus.transcription?.configured && recorder?.supported);
  hostedOption.disabled = !hostedReady;
  if (!hostedReady && $('input-mode').value === 'hosted') $('input-mode').value = 'browser';
  const mode = inputMode();
  const reason = !hostedStatus.transcription?.configured
    ? 'Hosted transcription इस server पर set up नहीं है, इसलिए browser recognition (या typing) इस्तेमाल होगी.'
    : !recorder?.supported ? 'यह browser audio recording नहीं देता, इसलिए browser recognition (या typing) इस्तेमाल होगी.' : '';
  const copy = wageVoiceCopy(hostedStatus, mode);
  $('input-mode-note').textContent = `${copy.inputNote} ${mode === 'hosted' ? '' : reason}`.trim();
  $('voice-consent-label').textContent = copy.consent;
  $('input-mode').querySelector('option[value="hosted"]').textContent = copy.hostedInputOption;
  $('voice-output').querySelector('option[value="hosted"]').textContent = copy.hostedOutputOption;
  $('voice-intro').textContent = copy.intro;
  // consent names one destination: a different destination (mode or provider) needs a fresh tick
  if (consentKey !== copy.consentKey) { $('voice-consent').checked = false; consentKey = copy.consentKey; }
}
let consentKey = null;
function populateHostedVoices() {
  const language = $('language').value;
  const select = $('hosted-voice');
  const options = (hostedStatus.candidates || []).filter(item => item.languages.includes(language));
  const saved = chosenVoice();
  select.replaceChildren(...(options.length
    ? [new Option('Voice चुनें · Pick one to audition', ''), ...options.map(item => new Option(item.label, item.id))]
    : [new Option(hostedStatus.configured ? 'No voices for this language' : 'Hosted voice not configured', '')]));
  if (saved && options.some(item => item.id === saved)) { select.value = saved; auditioned.add(saved); }
  syncVoiceButtons();
}
// A voice id belongs to one provider (shared boundary: voice-pref.js, also used by the business book).
function ttsProviderId() { return wageVoiceCopy(hostedStatus, 'hosted').ttsId; }
function chosenVoice() { return loadVoicePref(localStorage, ttsProviderId(), hostedStatus.candidates || []); }
// The server answered 409: it uses a different provider now. Nothing was sent or retried. Refresh what this page knows,
// withdraw the consent / voice choice that named the old provider, and make the person decide again.
async function providerChanged(kind, message) {
  recorder?.cancel(); hosted?.cancel();
  hostedStatus = await hosted.status();
  if (kind === 'stt') $('voice-consent').checked = false; // consent named the old transcription provider; a TTS change does not touch it
  if (kind === 'tts') $('voice-output').value = 'off';
  populateHostedVoices();
  applyInputMode();
  renderVoiceAvailability();
  applySpeechMode();
  announce(`${message || 'The speech provider on this server changed.'} कुछ भेजा नहीं गया. नई service का privacy note पढ़कर checkbox फिर चुनें.`, true);
}
function syncVoiceButtons() {
  const id = $('hosted-voice').value;
  $('voice-sample').disabled = !hostedStatus.configured || !id;
  $('voice-choose').disabled = !hostedStatus.configured || !id || !auditioned.has(id) || chosenVoice() === id;
  $('voice-choose').textContent = id && chosenVoice() === id ? 'चुनी हुई आवाज़ ✓ · Chosen' : 'यही आवाज़ चुनें · Use this voice';
}
function renderVoiceAvailability() {
  const hostedOption = $('voice-output').querySelector('option[value="hosted"]');
  const browserOption = $('voice-output').querySelector('option[value="browser"]');
  hostedOption.disabled = !hostedStatus.configured || !chosenVoice();
  browserOption.disabled = !(speech?.voiceOptions().length);
  const voices = speech?.voiceOptions() || [];
  const parts = [];
  parts.push(hostedStatus.configured ? 'Hosted voice is available. Listen to a sample, then choose one; the choice does not turn replies on.' : hostedStatus.reason || 'Hosted voice is not configured.');
  parts.push(voices.length ? `Browser voice: ${voices[0].name}.` : 'No matching browser voice loaded.');
  parts.push('Voice quality still needs a human listening check; nothing is claimed.');
  $('voice-availability').textContent = parts.join(' ');
  if ($('voice-output').value === 'hosted' && hostedOption.disabled) { $('voice-output').value = 'off'; applySpeechMode(); }
}
function applySpeechMode() {
  const mode = $('voice-output').value;
  speech?.setSpeechMode(mode, { hostedVoice: chosenVoice(), hostedProvider: ttsProviderId() });
  $('voice-summary-state').textContent = mode === 'off' ? 'बंद · Off' : mode === 'hosted' ? 'चालू · Hosted voice' : 'चालू · Browser voice';
}

Object.values(controls).forEach(control => control.addEventListener('input', invalidateReview));
controls.kind.addEventListener('change', () => { $('work-fields').hidden = controls.kind.value === 'payment'; });
$('interpret').addEventListener('click', interpretTranscript);
$('try-example').addEventListener('click', () => {
  controls.transcript.value = 'Ramesh ke yahan 3 din kaam kiya, 700 roz. Aaj 1000 mile.';
  invalidateReview(); controls.transcript.focus();
  announce('Example text भर दिया—यह unsaved है. “हिसाब समझें” दबाकर details देखें.');
});
$('review').addEventListener('click', () => {
  if (!notebook) { announce('Storage उपलब्ध नहीं है. अभी save नहीं किया जा सकता.', true); return; }
  const value = readControls();
  const preview = previewDraft(value);
  renderErrors(preview.errors);
  if (!preview.valid) { setReviewValid(false); announce('कुछ details missing या गलत हैं. लाल संदेश देखें, फिर review करें.', true); const first = document.querySelector('.field-error:not(:empty)'); first?.parentElement?.querySelector('input,select,textarea')?.focus(); return; }
  renderReview(preview);
  respond(isHindi() ? 'Details नीचे हैं। सही हैं तो हाँ बोलें या Confirm save दबाएँ।' : 'Review the details below. Say yes or press Confirm save if they are correct.', { fromVoice: true, spoken: readback(preview.record) });
});
async function saveReviewed({ fromVoice = false } = {}) {
  if (saving || !notebook) return;
  readControls();
  if (!reviewedSnapshot || reviewedSnapshot !== currentSnapshot()) {
    setReviewValid(false);
    const preview = previewDraft(draft);
    renderErrors(preview.errors);
    if (!preview.valid) {
      pendingField = Object.keys(preview.errors)[0];
      await respond(missingQuestion(pendingField), { fromVoice });
    } else {
      renderReview(preview);
      await respond(isHindi() ? 'पहले ये details जाँचें। सेव करने के लिए फिर से हाँ बोलें।' : 'Review these details first. Say yes again if you want to save.', { fromVoice, spoken: readback(preview.record) });
    }
    return;
  }
  const preview = previewDraft(draft);
  renderErrors(preview.errors);
  if (!preview.valid) { setReviewValid(false); announce('Details बदल गए हैं. फिर से review करें.', true); return; }
  saving = true;
  setDraftState('saving');
  recorder?.cancel();
  $('confirm').disabled = true;
  $('mic').disabled = true;
  Object.values(controls).forEach(control => { control.disabled = true; });
  speech?.stop();
  try {
    const result = await notebook.commit(draft, { confirmed: true });
    await refresh();
    const name = balances.find(item => item.employer.toLocaleLowerCase('en-IN') === result.record.employer.toLocaleLowerCase('en-IN'))?.employer;
    if (name) { $('employer-filter').value = name; renderBalance(); }
    draft = newDraft();
    pendingField = null;
    syncForm();
    setDraftState('saved');
    $('cancel').hidden = true;
    $('details-title').textContent = 'आपके बताए हुए details';
    await respond(result.duplicate
      ? (isHindi() ? 'यह entry पहले से सेव है। Duplicate नहीं बनाया।' : 'This entry was already saved. No duplicate was created.')
      : (isHindi() ? 'Entry सेव हो गई। हिसाब नीचे देख सकते हैं या नाम बोलकर पूछ सकते हैं।' : 'Entry saved. You can view the balance below or ask for it by name.'), { fromVoice });
  } catch (error) {
    saving = false;
    setReviewValid(false);
    setDraftState('failed');
    await respond(`Save की पुष्टि नहीं हो सकी; draft यहीं है. Retry से duplicate नहीं बनेगा. ${error.message}`, { fromVoice });
  } finally {
    saving = false;
    Object.values(controls).forEach(control => { control.disabled = false; });
    $('mic').disabled = false;
    $('confirm').disabled = !reviewedSnapshot || reviewedSnapshot !== currentSnapshot();
  }
}
$('confirm').addEventListener('click', () => { saveReviewed(); });
$('cancel').addEventListener('click', () => {
  discardDraft();
  announce('Unsaved draft हटाया. Saved history में कोई बदलाव नहीं हुआ.');
});
$('employer-filter').addEventListener('change', renderBalance);
$('download').addEventListener('click', async () => {
  if (!notebook) return;
  try { const employer = $('employer-filter').value; if (!employer) { announce('पहले exact employer चुनें.', true); return; } downloadFile('hisaboo-statement.csv', await notebook.statement(employer), 'text/csv;charset=utf-8'); announce('Personal statement डाउनलोड हुआ. यह official proof नहीं है.'); }
  catch (error) { announce(`Download नहीं हुआ: ${error.message}`, true); }
});
$('backup').addEventListener('click', async () => {
  if (!notebook) { announce('Storage उपलब्ध नहीं है; backup नहीं बन सका.', true); return; }
  try { downloadFile('hisaboo-journal.json', await notebook.backup(), 'application/json;charset=utf-8'); announce('Journal export डाउनलोड हुआ. इसे सुरक्षित रखें; इस build में import/restore नहीं है.'); }
  catch (error) { announce(`Backup नहीं बना: ${error.message}`, true); }
});
$('language').addEventListener('change', () => {
  const language = $('language').value;
  document.documentElement.lang = language;
  speech?.setLanguage(language);
  recorder?.setLanguage(language);
  hosted?.cancel();
  populateHostedVoices();
  controls.transcript.placeholder = language.startsWith('hi')
    ? 'जैसे: Ramesh ke yahan 3 din kaam kiya, 700 roz. 1000 mile.'
    : 'For example: Worked 3 days for Ramesh at 700 per day. Received 1000.';
  announce(language.startsWith('hi') ? 'हिन्दी/Hinglish voice चुनी गई.' : 'English voice selected.');
});
$('mic').addEventListener('click', async () => {
  if (!$('voice-consent').checked) { announce('पहले ऊपर की privacy बात पढ़कर checkbox चुनें. आप बिना mic के भी type कर सकते हैं.', true); $('voice-consent').focus(); return; }
  $('interim').textContent = '';
  hosted?.cancel(); // any audition or reply stops before a microphone opens
  if (inputMode() === 'hosted') {
    speech.stop();
    if (!recorder.supported) { announce('Recording उपलब्ध नहीं है. नीचे type करें.', true); return; }
    recorder.setLanguage($('language').value);
    // the provider the consent text on screen named, captured now for this recording
    await recorder.start({ provider: consentKey?.startsWith('stt:') ? consentKey.slice(4) : '' });
    return;
  }
  recorder.cancel();
  if (!speech?.supported) { announce('Browser voice recognition उपलब्ध नहीं है. नीचे type करें.', true); return; }
  speech.start();
});
$('stop').addEventListener('click', () => {
  if (recorder.state === 'recording') { recorder.stop(); return; }
  speech?.stop(); $('interim').textContent = '';
});
$('discard-recording').addEventListener('click', () => { recorder.cancel(); announce('Recording हटाई गई. कुछ भेजा या save नहीं गया.'); });
$('input-mode').addEventListener('change', () => { recorder.cancel(); speech.stop(); applyInputMode(); });
$('voice-output').addEventListener('change', applySpeechMode);
$('hosted-voice').addEventListener('change', () => { hosted.cancel(); syncVoiceButtons(); });
$('voice-sample').addEventListener('click', async () => {
  const id = $('hosted-voice').value;
  if (!id) return;
  if (recorder.state !== 'idle' || speech.state === 'listening') { announce('पहले recording रोकें; sample तभी बजेगा जब mic बंद हो.', true); return; }
  speech.stop();
  const language = $('language').value;
  $('voice-sample').disabled = true;
  $('voice-availability').textContent = 'नमूना बन रहा है… Generating a short generic sample (this uses the hosted voice service).';
  try {
    const played = await hosted.speak(SAMPLE_TEXT[language], { voice: id, language, provider: ttsProviderId(), onPlaying: () => { $('voice-availability').textContent = 'नमूना बज रहा है… Playing sample.'; } });
    if (played) { auditioned.add(id); $('voice-availability').textContent = 'Sample played. अगर आवाज़ पसंद है तो “यही आवाज़ चुनें” दबाएँ.'; }
  } catch (error) { if (error.code === 'provider_not_active') await providerChanged('tts', error.message); else $('voice-availability').textContent = `Sample नहीं बजा: ${error.message}`; }
  finally { syncVoiceButtons(); }
});
$('voice-choose').addEventListener('click', () => {
  const id = $('hosted-voice').value;
  if (!id || !auditioned.has(id)) return;
  saveVoicePref(localStorage, ttsProviderId(), id);
  renderVoiceAvailability(); syncVoiceButtons(); applySpeechMode();
  announce('आवाज़ चुनी गई. जवाब सुनना अब भी बंद है जब तक आप “जवाब कैसे सुनें” चालू न करें. कोई entry नहीं बदली.');
});
window.addEventListener('pagehide', () => { recorder?.cancel(); hosted?.cancel(); speech?.destroy(); });
init();
