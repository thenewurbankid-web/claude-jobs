// app.js — the dashboard itself: renders the store and wires the buttons.
// It talks to the agent layer through the same tools an agent would call,
// so a run started by hand and a run started by Claude are the same thing.

import { Store, SOURCE_PRESETS } from './store.js';
import { buildTools } from './tools.js';
import { publishTools } from './webmcp.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const short = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

const store = new Store();
const activity = [];
const tools = buildTools(store, {
  onToolCall: ({ name, args }) => {
    activity.unshift({ name, args, ts: new Date().toISOString() });
    activity.length = Math.min(activity.length, 40);
    renderActivity();
  },
});
const callTool = (name, args) => globalThis.claudeJobs.call(name, args);

let selectedId = store.listJobs()[0] ? store.listJobs()[0].id : null;
let memoryQuery = '';

/* ---------------- brief ---------------- */

function briefText(job) {
  if (!job) return '—';
  const runs = store.runsFor(job.id);
  const last = runs.find((r) => r.finishedAt);
  const lines = [
    `JOB        ${job.name}`,
    `GOAL       ${job.goal || '(not set)'}`,
    '',
    'STANDING CONTEXT',
    job.context ? job.context.replace(/^/gm, '  ') : '  (none)',
    '',
    'STEPS',
    ...job.steps
      .filter((s) => s.enabled !== false)
      .map((s, i) => [`  ${i + 1}. ${s.source}`, `     url: ${s.url || '(none)'}`, `     look for: ${s.instruction || '(anything relevant)'}`].join('\n')),
    '',
    'LAST RUN',
    last ? `  ${short(last.startedAt)} — ${last.summary || '(no digest recorded)'}` : '  none yet',
    '',
    'HOW TO RUN THIS',
    `  1. start-job { "job": "${job.name}" }   → gives you run_id and the steps`,
    '  2. for each step: open its url, read it, then',
    '     record-step-result { "run_id", "step_id", "source", "finding" }',
    '  3. finish-job { "run_id", "summary" }  → stores the digest as memory',
    '',
    'CALLING THESE',
    '  Native WebMCP tools where the browser has it. Everywhere else, same tools',
    '  from page script — no WebMCP needed:',
    `    await window.claudeJobs.call('start-job', { job: '${job.name}' })`,
  ];
  return lines.join('\n');
}

/* ---------------- renders ---------------- */

function renderJobs() {
  const list = $('job-list');
  list.replaceChildren();
  for (const job of store.listJobs()) {
    const li = el('li');
    const b = el('button', 'job-item');
    b.type = 'button';
    b.setAttribute('aria-current', String(job.id === selectedId));
    b.append(el('strong', null, job.name));
    const open = store.openRun(job.id);
    b.append(el('span', 'meta', `${job.steps.length} steps · ${job.steps.map((s) => s.source).join(', ') || 'no sources'}${open ? ' · run open' : ''}`));
    b.addEventListener('click', () => { selectedId = job.id; renderAll(); });
    li.append(b);
    list.append(li);
  }
  if (!store.listJobs().length) list.append(el('li', 'hint', 'No jobs yet.'));
}

function renderPalette() {
  const ul = $('source-palette');
  ul.replaceChildren();
  for (const p of SOURCE_PRESETS) {
    const li = el('li');
    const b = el('button', null);
    b.type = 'button';
    b.append(el('span', null, p.name), el('span', 'u', p.url.replace(/^https?:\/\//, '')));
    b.addEventListener('click', async () => {
      if (!selectedId) return;
      await callTool('add-step', { job: selectedId, source: p.name, url: p.url, instruction: p.hint });
      renderAll();
    });
    li.append(b);
    ul.append(li);
  }
}

function renderSteps(job) {
  const ol = $('step-list');
  ol.replaceChildren();
  job.steps.forEach((s, i) => {
    const li = el('li', `step${s.enabled === false ? ' disabled' : ''}`);

    const top = el('div', 'step-top');
    top.append(el('span', 'step-n', String(i + 1)));

    const src = el('input');
    src.type = 'text';
    src.value = s.source;
    src.setAttribute('aria-label', 'Source name');
    src.addEventListener('change', () => store.updateStep(job.id, s.id, { source: src.value }));
    top.append(src, el('span', 'spacer'));

    const mk = (label, title, fn) => {
      const b = el('button', 'icon', label);
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    top.append(
      mk('↑', 'Move up', () => { store.moveStep(job.id, s.id, -1); renderAll(); }),
      mk('↓', 'Move down', () => { store.moveStep(job.id, s.id, 1); renderAll(); }),
      mk(s.enabled === false ? '○' : '●', 'Enable / skip this step', () => { store.updateStep(job.id, s.id, { enabled: s.enabled === false }); renderAll(); }),
      mk('✕', 'Remove step', () => { store.removeStep(job.id, s.id); renderAll(); })
    );
    li.append(top);

    const grid = el('div', 'step-grid');
    const url = el('input');
    url.type = 'url';
    url.placeholder = 'https://…';
    url.value = s.url;
    url.setAttribute('aria-label', 'Step URL');
    url.addEventListener('change', () => { store.updateStep(job.id, s.id, { url: url.value }); renderBrief(); });

    const ins = el('textarea');
    ins.rows = 2;
    ins.placeholder = 'What to look for here…';
    ins.value = s.instruction;
    ins.setAttribute('aria-label', 'What to look for');
    ins.addEventListener('change', () => { store.updateStep(job.id, s.id, { instruction: ins.value }); renderBrief(); });

    grid.append(url, ins);
    li.append(grid);
    ol.append(li);
  });
  $('step-count').textContent = `${job.steps.filter((s) => s.enabled !== false).length} active of ${job.steps.length}`;
}

function renderEditor() {
  const job = selectedId ? store.getJob(selectedId) : null;
  $('job-empty').hidden = Boolean(job);
  $('job-editor').hidden = !job;
  if (!job) return;

  const bind = (id, key) => {
    const node = $(id);
    if (document.activeElement !== node) node.value = job[key] || '';
    node.onchange = () => { store.updateJob(job.id, { [key]: node.value }); renderJobs(); renderBrief(); };
  };
  bind('job-name', 'name');
  bind('job-goal', 'goal');
  bind('job-context', 'context');
  renderSteps(job);
}

function renderBrief() {
  $('agent-brief').textContent = briefText(selectedId ? store.getJob(selectedId) : null);
}

function renderMemory() {
  const box = $('memory');
  box.replaceChildren();

  if (memoryQuery) {
    const hits = store.searchMemory(memoryQuery, { limit: 30 });
    if (!hits.length) { box.append(el('p', 'hint', `Nothing in memory matches “${memoryQuery}”.`)); return; }
    for (const h of hits) {
      const card = el('div', 'run');
      const head = el('div', 'run-head');
      head.append(el('span', null, `${h.job}${h.source ? ' · ' + h.source : ''}`), el('span', null, short(h.ts)));
      card.append(head, el('p', null, h.text));
      box.append(card);
    }
    return;
  }

  const runs = selectedId ? store.runsFor(selectedId) : [];
  if (!runs.length) { box.append(el('p', 'hint', 'No runs recorded for this job yet.')); return; }
  for (const run of runs.slice(0, 12)) {
    const card = el('div', 'run');
    const head = el('div', 'run-head');
    head.append(el('span', null, short(run.startedAt)));
    head.append(el('span', run.finishedAt ? null : 'run-open', run.finishedAt ? `${run.entries.length} findings` : 'open'));
    card.append(head);
    if (run.summary) card.append(el('p', null, run.summary));
    for (const e of run.entries) {
      const row = el('div', 'entry');
      if (e.source) row.append(el('b', null, e.source + ': '));
      row.append(document.createTextNode(e.text));
      card.append(row);
    }
    box.append(card);
  }
}

function renderActivity() {
  const ul = $('activity');
  ul.replaceChildren();
  if (!activity.length) { ul.append(el('li', 'hint', 'No tool calls yet.')); return; }
  for (const a of activity) {
    ul.append(el('li', null, `${new Date(a.ts).toLocaleTimeString()}  ${a.name}  ${JSON.stringify(a.args)}`.slice(0, 220)));
  }
}

function renderStats() {
  const s = store.stats();
  $('stats').textContent = `${s.jobs} jobs · ${s.runs} runs · ${s.entries} findings in memory`;
}

function renderContract() {
  const ul = $('contract-list');
  ul.replaceChildren();
  for (const t of tools) {
    const li = el('li');
    li.append(el('code', null, t.name), document.createTextNode(' — ' + t.description.split('.')[0] + '.'));
    ul.append(li);
  }
}

function renderAll() {
  renderJobs();
  renderEditor();
  renderBrief();
  renderMemory();
  renderStats();
}

/* ---------------- actions ---------------- */

function openTabs(job) {
  const steps = job.steps.filter((s) => s.enabled !== false && s.url);
  let blocked = 0;
  for (const s of steps) {
    const w = window.open(s.url, '_blank', 'noopener');
    if (!w) blocked += 1;
  }
  $('tabs-hint').textContent = blocked
    ? `${steps.length - blocked} of ${steps.length} tabs opened — Chrome blocked ${blocked}. Allow pop-ups for this site (the icon at the right of the address bar), or let the agent navigate instead.`
    : `Opened ${steps.length} tabs.`;
  return { opened: steps.length - blocked, blocked };
}

function wire() {
  $('btn-new-job').addEventListener('click', async () => {
    const r = await callTool('create-job', { name: 'New job', goal: '', steps: [] });
    selectedId = r.job_id;
    renderAll();
    $('job-name').focus();
    $('job-name').select();
  });

  $('btn-delete-job').addEventListener('click', () => {
    const job = store.getJob(selectedId);
    if (!job) return;
    if (!confirm(`Delete “${job.name}” and its ${store.runsFor(job.id).length} recorded runs?`)) return;
    store.deleteJob(job.id);
    selectedId = store.listJobs()[0] ? store.listJobs()[0].id : null;
    renderAll();
  });

  $('btn-open-tabs').addEventListener('click', () => {
    const job = store.getJob(selectedId);
    if (job) openTabs(job);
  });

  $('btn-start-run').addEventListener('click', async () => {
    const job = store.getJob(selectedId);
    if (!job) return;
    const r = await callTool('start-job', { job: job.id });
    openTabs(job);
    $('tabs-hint').textContent += `  Run ${r.run_id} is open — ask Claude to work this job and it will write its findings back here.`;
    renderAll();
  });

  $('btn-copy-brief').addEventListener('click', async () => {
    const text = briefText(store.getJob(selectedId));
    try {
      await navigator.clipboard.writeText(text);
      $('tabs-hint').textContent = 'Brief copied.';
    } catch {
      $('agent-brief').focus();
      $('tabs-hint').textContent = 'Could not reach the clipboard — the brief is selected above, copy it by hand.';
    }
  });

  $('btn-export').addEventListener('click', () => {
    const blob = new Blob([store.exportJSON()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `claude-jobs-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('btn-import').addEventListener('click', () => $('file-import').click());
  $('file-import').addEventListener('change', async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      const n = store.importJSON(await file.text(), { merge: confirm('Merge into what is here? Cancel replaces everything.') });
      selectedId = store.listJobs()[0] ? store.listJobs()[0].id : null;
      renderAll();
      alert(`Imported — ${n} jobs now on the board.`);
    } catch (e) {
      alert(`Import failed: ${e.message}`);
    }
    ev.target.value = '';
  });

  $('memory-search').addEventListener('input', (ev) => { memoryQuery = ev.target.value.trim(); renderMemory(); });

  // Anything the agent changes through a tool re-renders the board live.
  store.subscribe(() => { renderJobs(); renderMemory(); renderStats(); renderBrief(); });
}

/* ---------------- boot ---------------- */

async function boot() {
  wire();
  renderContract();
  renderPalette();
  renderAll();

  const status = await publishTools(tools);
  const pill = $('mcp-pill');
  // Both states are working states: WebMCP only changes how the agent finds
  // the tools, never whether they work.
  pill.textContent = `${status.tools.length} tools ready · ${status.native ? status.surface : 'page bridge'}`;
  pill.className = 'pill pill-ok';
  pill.title = status.native
    ? `Registered natively on ${status.surface}: ${status.tools.join(', ')}`
    : `No WebMCP surface in this browser, which is fine — every tool is callable as `
      + `window.claudeJobs.call(name, args): ${status.tools.join(', ')}`
      + (status.error ? `\n(${status.error})` : '');
}

boot();
