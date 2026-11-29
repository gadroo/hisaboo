// Pure: the wage page's voice wording, derived from the server status (which is derived from the provider registry).
// No vendor name is written here or in index.html; whatever provider is active is the one the person is told about.
import { describeProviders } from './speech-session.js';

export function wageVoiceCopy(status, mode) {
  const stt = describeProviders(status, 'stt');
  const tts = describeProviders(status, 'tts');
  const label = stt.active?.label || 'hosted transcription service';
  const model = status?.transcription?.model || stt.active?.model || '';
  const maxSeconds = status?.transcription?.maxSeconds ?? '';
  const hostedOn = mode === 'hosted';
  return {
    sttId: stt.activeId,
    ttsId: tts.activeId,
    hostedInputOption: `Hosted transcription (${label}) — recording आपके server से ${label} को जाती है`,
    hostedOutputOption: `Hosted voice (${tts.active?.label || 'not configured'}) — नीचे आवाज़ चुनें`,
    uploading: `Recording ${label} को भेजकर लिखित रूप में बदली जा रही है… Transcribing; nothing is saved.`,
    inputNote: hostedOn
      ? `Hosted: recording आपके अपने server से होकर ${label}${model ? ` (${model})` : ''} को जाती है, भाषा बदली नहीं जाती. Recording खुद save नहीं होती. अधिकतम ${maxSeconds} सेकंड.${stt.disclosure ? ` ${stt.disclosure}` : ''}`
      : 'Browser recognition: आपका browser/vendor आवाज़ को online process कर सकता है.',
    consent: hostedOn
      ? `मैं समझता/समझती हूँ: mic दबाने पर मेरी आवाज़ की recording ${label} को भेजी जाएगी और वह text वापस आएगा. Ledger नहीं भेजा जाता; entry तभी save होगी जब मैं confirm करूँ.`
      : 'मैं समझता/समझती हूँ: browser की voice service आवाज़ online process कर सकती है. Entry तभी save होगी जब मैं confirm करूँ.',
    intro: `जब आप mic दबाते हैं, hosted mode में सिर्फ़ वही recording चुनी हुई speech service (${label}) को भेजी जाती है; ledger कभी नहीं भेजा जाता.`,
    // consent is only valid for the exact destination it named
    consentKey: hostedOn ? `stt:${stt.activeId}` : 'stt:browser',
  };
}
