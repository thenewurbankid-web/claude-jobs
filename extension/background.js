// background.js — the runner. This is the part that works with no tab open
// and no Claude attached: chrome.alarms wakes it, it runs each job's saved
// extractors in real tabs, stores the result, and notifies.

import { resolvePlan, nextDue } from './shared/resolve.js';

const STATE_KEY = 'claude-jobs/v3';
const DEFAULT_COCKPIT = 'https://thenewurbankid-web.github.io/claude-jobs/';
const ALARM_PREFIX = 'job:';

const uid = (p = 'id') => `${p}_${Math.random().toString(36).slice(2, 9)}`;

async function readState() {
  const got = await chrome.storage.local.get(STATE_KEY);
  return got[STATE_KEY] || { version: 3, groups: [], jobs: [], runs: [] };
}

async function writeState(state) {
  await chrome.storage.local.set({ [STATE_KEY]: state });
  return state;
}

async function cockpitUrl() {
  const { cockpitUrl: url } = await chrome.storage.local.get('cockpitUrl');
  return url || DEFAULT_COCKPIT;
}

/* ---------- running an extractor in a real tab ---------- */

const sameTarget = (tabUrl, wanted) => {
  try {
    const a = new URL(tabUrl);
    const b = new URL(wanted);
    return a.origin === b.origin && a.pathname.replace(/\/$/, '') === b.pathname.replace(/\/$/, '');
  } catch { return false; }
};

function waitForComplete(tabId, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('the tab did not finish loading'));
    }, timeout);
    const listener = (id, info) => {
      if (id !== tabId || info.status !== 'complete') return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      // Give client-rendered pages a moment to paint before reading them.
      setTimeout(resolve, 900);
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        setTimeout(resolve, 900);
      }
    }).catch(() => {});
  });
}

// Running a saved extractor means running a string, and MV3's extension CSP
// refuses eval in content scripts. chrome.userScripts is the API meant for
// exactly this: user-authored code, in a world that permits it. It needs the
// "Allow user scripts" toggle on the extension's details page.
const wrap = (code) => `(function () {
  try {
    const out = (function () { ${code} })();
    return { ok: true, value: JSON.parse(JSON.stringify(out === undefined ? null : out)) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
})()`;

const userScriptsReady = async () => {
  if (!chrome.userScripts) return false;
  try {
    // Throws if the user has not allowed user scripts for this extension.
    await chrome.userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
};

async function execInTab(tabId, code) {
  if (await userScriptsReady()) {
    const [res] = await chrome.userScripts.execute({
      target: { tabId },
      js: [{ code: wrap(code) }],
      world: 'USER_SCRIPT',
    });
    if (res && res.error) throw new Error(String(res.error));
    return res && res.result;
  }
  // Older Chrome, or user scripts not allowed yet: try the scripting API and
  // say plainly what to turn on if its CSP refuses the string.
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [code],
      func: (src) => {
        try {
          const out = new Function(`"use strict"; ${src}`)();
          return { ok: true, value: JSON.parse(JSON.stringify(out === undefined ? null : out)) };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      },
    });
    return res && res.result;
  } catch (e) {
    throw new Error(
      'Could not run the extractor. Open chrome://extensions, click Details on "Claude Jobs runner", and turn on "Allow user scripts". '
      + `(${(e && e.message) || e})`
    );
  }
}

async function runExtractorInTab({ url, code }) {
  if (!url) throw new Error('that step has no url');
  const open = await chrome.tabs.query({});
  let tab = open.find((t) => t.url && sameTarget(t.url, url));
  let opened = false;
  if (!tab) {
    tab = await chrome.tabs.create({ url, active: false });
    opened = true;
    await waitForComplete(tab.id);
  }
  try {
    const out = await execInTab(tab.id, String(code));
    if (!out) throw new Error('the extractor returned nothing');
    if (!out.ok) throw new Error(out.error);
    return out.value;
  } finally {
    // Only close what we opened — never a tab the user had.
    if (opened) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/* ---------- running a whole job ---------- */

async function runJob(jobId, via = 'alarm') {
  const state = await readState();
  const job = (state.jobs || []).find((j) => j.id === jobId);
  if (!job) throw new Error(`no job ${jobId}`);

  const { plan, problems } = resolvePlan(state, jobId);
  const run = { id: uid('run'), jobId, jobName: job.name, startedAt: new Date().toISOString(), finishedAt: null, entries: [], summary: '', data: null, ranBy: via };

  const collected = [];
  const needsAgent = [];

  for (const step of plan) {
    if (!step.extractor) {
      needsAgent.push({ ref: step.ref, label: step.label, url: step.url, why: 'no extractor saved' });
      continue;
    }
    try {
      const value = await runExtractorInTab({ url: step.url, code: step.extractor });
      collected.push({ ref: step.ref, label: step.label, url: step.url, data: value });
      run.entries.push({ id: uid('e'), ref: step.ref, source: step.label, text: Array.isArray(value) ? `${value.length} items` : 'ok', data: value, viaExtractor: true, ts: new Date().toISOString() });
    } catch (e) {
      needsAgent.push({ ref: step.ref, label: step.label, url: step.url, why: `extractor failed: ${(e && e.message) || e}` });
    }
  }

  run.finishedAt = new Date().toISOString();
  run.data = { job: job.name, at: run.startedAt, steps: collected };
  run.summary = `${collected.length} of ${plan.length} steps collected${needsAgent.length ? `, ${needsAgent.length} need Claude` : ''}.`;

  state.runs = [run, ...(state.runs || [])].slice(0, 200);
  const stored = state.jobs.find((j) => j.id === jobId);
  if (stored && stored.schedule) stored.schedule.lastFiredAt = new Date().toISOString();
  await writeState(state);

  await notify({
    title: `${job.name} — ${collected.length}/${plan.length} collected`,
    message: needsAgent.length
      ? `${needsAgent.length} step${needsAgent.length === 1 ? '' : 's'} need Claude. Open the dashboard and ask it to finish the run.`
      : 'Every step ran from its saved script. Open the dashboard to see it.',
  });

  if (job.schedule && job.schedule.enabled) await scheduleJob(stored || job);
  return { runId: run.id, collected: collected.length, needsAgent, problems };
}

async function notify({ title, message }) {
  try {
    await chrome.notifications.create(uid('n'), {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icon128.png'),
      title: title || 'Claude Jobs',
      message: message || '',
    });
  } catch (e) {
    console.warn('notification failed', e);
  }
  return { ok: true };
}

/* ---------- schedules ---------- */

async function scheduleJob(job) {
  const when = nextDue(job, new Date());
  if (!when) return null;
  await chrome.alarms.create(ALARM_PREFIX + job.id, { when: when.getTime() });
  return when.toISOString();
}

async function syncSchedules(jobs) {
  const existing = await chrome.alarms.getAll();
  await Promise.all(existing.filter((a) => a.name.startsWith(ALARM_PREFIX)).map((a) => chrome.alarms.clear(a.name)));
  const set = [];
  for (const j of jobs || []) {
    const when = await scheduleJob(j);
    if (when) set.push({ job: j.name, next: when });
  }
  return { scheduled: set };
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm.name.startsWith(ALARM_PREFIX)) return;
  const jobId = alarm.name.slice(ALARM_PREFIX.length);
  try {
    await runJob(jobId, 'schedule');
  } catch (e) {
    await notify({ title: 'Claude Jobs — run failed', message: String((e && e.message) || e) });
  }
});

/* ---------- messages from the cockpit ---------- */

const handlers = {
  ping: async () => ({ version: chrome.runtime.getManifest().version }),
  listTabs: async () => {
    const tabs = await chrome.tabs.query({});
    return { tabs: tabs.filter((t) => t.url && /^https?:/.test(t.url)).map((t) => ({ url: t.url, title: t.title || t.url, windowId: t.windowId })) };
  },
  runExtractor: async ({ url, code }) => ({ value: await runExtractorInTab({ url, code }) }),
  runJob: async ({ jobId }) => runJob(jobId, 'cockpit'),
  syncSchedules: async ({ jobs }) => syncSchedules(jobs),
  getState: async () => ({ state: await readState() }),
  setState: async ({ state }) => {
    // The cockpit owns jobs and groups; the worker owns runs, because it
    // writes them while no page is open. Merge rather than overwrite.
    const mine = await readState();
    const merged = { ...state, runs: mergeRuns(mine.runs || [], state.runs || []) };
    await writeState(merged);
    return { saved: true, runs: merged.runs.length };
  },
  notify: async (p) => notify(p),
};

function mergeRuns(a, b) {
  const seen = new Map();
  for (const r of [...a, ...b]) if (r && r.id && !seen.has(r.id)) seen.set(r.id, r);
  return [...seen.values()].sort((x, y) => String(y.startedAt).localeCompare(String(x.startedAt))).slice(0, 200);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const fn = handlers[msg && msg.type];
  if (!fn) { sendResponse({ ok: false, error: `unknown message ${msg && msg.type}` }); return false; }
  fn(msg.payload || {})
    .then((result) => sendResponse(result))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

chrome.action.onClicked.addListener(async () => {
  const url = await cockpitUrl();
  const [open] = await chrome.tabs.query({ url: `${url}*` });
  if (open) chrome.tabs.update(open.id, { active: true });
  else chrome.tabs.create({ url });
});

chrome.runtime.onInstalled.addListener(async () => {
  const state = await readState();
  await syncSchedules((state.jobs || []).filter((j) => j.schedule && j.schedule.enabled));
});
