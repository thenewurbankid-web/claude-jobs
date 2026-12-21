// bridge.js — content script on the cockpit's own origin.
//
// It is the only thing that can talk to both sides: the page posts messages
// at it, it forwards them to the background worker, and posts the answer
// back. It deliberately relays a fixed set of message types and nothing else,
// so a different page on this origin cannot reach the extension's powers.

const FROM_PAGE = 'claude-jobs/cockpit';
const TO_PAGE = 'claude-jobs/ext';
const ALLOWED = new Set(['ping', 'listTabs', 'runExtractor', 'runJob', 'syncSchedules', 'getState', 'setState', 'notify']);

window.addEventListener('message', async (ev) => {
  if (ev.source !== window) return;
  const msg = ev.data;
  if (!msg || msg.source !== FROM_PAGE || !msg.id) return;
  if (!ALLOWED.has(msg.type)) {
    window.postMessage({ source: TO_PAGE, id: msg.id, ok: false, error: `Not a permitted message: ${msg.type}` }, location.origin);
    return;
  }
  try {
    const result = await chrome.runtime.sendMessage({ type: msg.type, payload: msg.payload || {} });
    if (result && result.ok === false) {
      window.postMessage({ source: TO_PAGE, id: msg.id, ok: false, error: result.error }, location.origin);
    } else {
      window.postMessage({ source: TO_PAGE, id: msg.id, ok: true, result }, location.origin);
    }
  } catch (e) {
    window.postMessage({ source: TO_PAGE, id: msg.id, ok: false, error: String((e && e.message) || e) }, location.origin);
  }
});

// Let the cockpit show "runner installed" without a round trip.
document.documentElement.dataset.claudeJobsRunner = chrome.runtime.getManifest().version;
