// ext.js — the cockpit's side of the bridge to the browser extension.
//
// The page cannot read your tabs or run code in them. The extension can. A
// content script injected on this origin relays messages between the two.
// Everything here degrades to "not installed" cleanly: the cockpit is fully
// usable without the extension, it just cannot run anything by itself.

const OUT = 'claude-jobs/cockpit';
const IN = 'claude-jobs/ext';
const DEFAULT_TIMEOUT = 20000;

let seq = 0;
let status = { installed: false, version: null, checked: false };

function request(type, payload = {}, timeout = DEFAULT_TIMEOUT) {
  return new Promise((resolve) => {
    const id = `c${(seq += 1)}`;
    const timer = setTimeout(() => {
      removeEventListener('message', onMsg);
      resolve({ ok: false, error: 'The extension did not answer.' });
    }, timeout);
    const onMsg = (ev) => {
      const d = ev.data;
      if (!d || d.source !== IN || d.id !== id) return;
      clearTimeout(timer);
      removeEventListener('message', onMsg);
      resolve(d.ok ? { ok: true, result: d.result } : { ok: false, error: d.error || 'Extension error.' });
    };
    addEventListener('message', onMsg);
    postMessage({ source: OUT, id, type, payload }, location.origin);
  });
}

/** Is the extension there? Cheap, and safe to call repeatedly. */
export async function detect({ force = false } = {}) {
  if (status.checked && !force) return status;
  const res = await request('ping', {}, 1200);
  status = { installed: res.ok, version: res.ok ? res.result.version : null, checked: true };
  return status;
}

export const extStatus = () => status;

/** Every tab currently open in the browser: [{url, title, windowId}] */
export async function listOpenTabs() {
  const res = await request('listTabs');
  return res.ok ? res.result.tabs : [];
}

/**
 * Run an extractor in a tab on `url` and return whatever it produced.
 * The extension finds an open tab on that url, or opens one in the
 * background, injects the code, and closes the tab again if it opened it.
 */
export async function runExtractor({ url, code, label }) {
  return request('runExtractor', { url, code, label }, 45000);
}

/** Ask the extension to run a whole job now, with no page involvement. */
export async function runJobInExtension(jobId) {
  return request('runJob', { jobId }, 120000);
}

/** Push the current schedules so chrome.alarms matches what the cockpit shows. */
export async function syncSchedules(jobs) {
  return request('syncSchedules', {
    jobs: jobs.filter((j) => j.schedule && j.schedule.enabled)
      .map((j) => ({ id: j.id, name: j.name, schedule: j.schedule })),
  });
}

export async function readExtensionState() {
  const res = await request('getState');
  return res.ok ? res.result.state : null;
}

export async function writeExtensionState(state) {
  return request('setState', { state });
}

export async function notify({ title, message }) {
  return request('notify', { title, message });
}
