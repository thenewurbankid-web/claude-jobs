// app.js — the cockpit. Renders the store, wires the buttons, and keeps the
// page, the extension and the agent looking at the same state.

import { Store } from './store.js';
import { buildTools } from './tools.js';
import { publishTools } from './webmcp.js';
import { runSandboxed, renderViewFrame } from './sandbox.js';
import { runJob, assembleRun } from './runner.js';
import * as ext from './ext.js';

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
let selectedId = store.listJobs()[0] ? store.listJobs()[0].id : null;
let memoryQuery = '';
let lastRunData = null;

const tools = buildTools(store, {
  runJob,
  assembleRun,
  runSandboxed,
  extStatus: ext.extStatus,
  listOpenTabs: ext.listOpenTabs,
  runJobInExtension: ext.runJobInExtension,
  syncSchedules: ext.syncSchedules,
  onToolCall: ({ name, args }) => {
    activity.unshift({ name, args, ts: new Date().toISOString() });
    activity.length = Math.min(activity.length, 40);
    renderActivity();
  },
});
const call = (name, args) => globalThis.claudeJobs.call(name, args);
const current = () => (selectedId ? store.getJob(selectedId) : null);

/* ---------------- brief ---------------- */

function briefText(job) {
  if (!job) return '—';
  const { plan, contexts, problems } = store.resolveJob(job.id);
  const last = store.runsFor(job.id).find((r) => r.finishedAt);
  return [
    `JOB     ${job.name}`,
    `GOAL    ${job.goal || '(not set)'}`,
    '',
    'STANDING CONTEXT',
    contexts.length ? contexts.map((c) => `  [${c.job}] ${c.context}`).join('\n') : '  (none)',
    '',
    `PLAN (${plan.length} steps after expanding groups and included jobs)`,
    ...plan.map((p) => `  ${p.order}. ${p.label}${p.via.length ? `  ← ${p.via.join(' / ')}` : ''}\n     ${p.url}\n     ${p.extractor ? 'has a saved extractor — runs without you' : `read for: ${p.instruction || 'anything relevant'}`}`),
    problems.length ? `\nPROBLEMS\n${problems.map((p) => `  ${p.kind}: ${p.detail}`).join('\n')}` : '',
    '',
    'LAST RUN',
    last ? `  ${short(last.startedAt)} (${last.ranBy}) — ${last.summary || '(no digest)'}` : '  none yet',
    '',
    'HOW TO RUN THIS',
    `  run-job-now { "job": "${job.name}" }`,
    '  anything in needs_agent: open it, read it, record-step-result,',
    '  then save-extractor so the next run does not need you.',
  ].join('\n');
}

/* ---------------- left pane ---------------- */

function renderJobs() {
  const list = $('job-list');
  list.replaceChildren();
  for (const job of store.listJobs()) {
    const li = el('li');
    const b = el('button', 'job-item');
    b.type = 'button';
    b.setAttribute('aria-current', String(job.id === selectedId));
    b.append(el('strong', null, job.name));
    const { plan } = store.resolveJob(job.id);
    const withCode = plan.filter((p) => p.extractor).length;
    const bits = [`${plan.length} steps`, `${withCode}/${plan.length} scripted`];
    if (job.schedule && job.schedule.enabled) bits.push(short(store.nextDue(job) && store.nextDue(job).toISOString()));
    b.append(el('span', 'meta', bits.join(' · ')));
    b.addEventListener('click', () => { selectedId = job.id; renderAll(); });
    li.append(b);
    list.append(li);
  }
  if (!store.listJobs().length) list.append(el('li', 'hint', 'No jobs yet.'));
}

function renderPalette() {
  const box = $('palette');
  box.replaceChildren();
  const job = current();
  if (!job) { box.append(el('p', 'hint', 'Select a job first.')); return; }

  for (const g of store.listGroups()) {
    const head = el('div', 'pal-head');
    head.append(el('span', null, g.name));
    const whole = el('button', 'icon', '+ all');
    whole.type = 'button';
    whole.title = `Add the whole ${g.name} group as one step`;
    whole.addEventListener('click', async () => { await call('add-step', { job: job.id, group: g.id }); renderAll(); });
    head.append(whole);
    box.append(head);
    for (const t of g.tabs) {
      const b = el('button', 'pal-item');
      b.type = 'button';
      b.append(el('span', null, t.label), el('span', 'u', t.extractor && t.extractor.code ? 'scripted' : t.url.replace(/^https?:\/\//, '').slice(0, 30)));
      b.addEventListener('click', async () => { await call('add-step', { job: job.id, tab: t.id }); renderAll(); });
      box.append(b);
    }
  }

  const others = store.listJobs().filter((j) => j.id !== job.id);
  if (others.length) {
    box.append(el('div', 'pal-head', 'Include a job'));
    for (const j of others) {
      const b = el('button', 'pal-item');
      b.type = 'button';
      b.append(el('span', null, j.name), el('span', 'u', `${store.resolveJob(j.id).plan.length} steps`));
      b.addEventListener('click', async () => { await call('add-step', { job: job.id, include: j.id }); renderAll(); });
      box.append(b);
    }
  }
}

function renderGroups() {
  const box = $('groups');
  box.replaceChildren();
  for (const g of store.listGroups()) {
    const card = el('div', 'group');
    const head = el('div', 'group-head');
    const name = el('input');
    name.type = 'text';
    name.value = g.name;
    name.setAttribute('aria-label', 'Group name');
    name.addEventListener('change', () => { store.renameGroup(g.id, name.value); renderAll(); });
    const del = el('button', 'icon', '✕');
    del.type = 'button';
    del.title = 'Delete group';
    del.addEventListener('click', () => {
      if (confirm(`Delete group “${g.name}”? Steps pointing at it will show as a problem.`)) { store.deleteGroup(g.id); renderAll(); }
    });
    head.append(name, del);
    card.append(head);

    for (const t of g.tabs) {
      const row = el('div', 'tabrow');
      row.append(el('span', 'tabname', t.label));
      if (t.extractor && t.extractor.code) {
        const dot = el('span', `dot ${t.extractor.lastOk === false ? 'dot-bad' : 'dot-ok'}`, '●');
        dot.title = `Extractor saved${t.extractor.lastRunAt ? `, last ran ${short(t.extractor.lastRunAt)}` : ''}`;
        row.append(dot);
      }
      const x = el('button', 'icon', '✕');
      x.type = 'button';
      x.title = 'Remove tab';
      x.addEventListener('click', () => { store.removeTab(g.id, t.id); renderAll(); });
      row.append(el('span', 'spacer'), x);
      card.append(row);
    }

    const add = el('form', 'addtab');
    const url = el('input');
    url.type = 'url';
    url.placeholder = 'https://… then Enter';
    url.required = true;
    url.setAttribute('aria-label', `Add a tab to ${g.name}`);
    add.append(url);
    add.addEventListener('submit', async (e) => {
      e.preventDefault();
      let label = url.value.replace(/^https?:\/\//, '').split('/')[0];
      await call('add-tab', { group: g.id, url: url.value, label });
      url.value = '';
      renderAll();
    });
    card.append(add);
    box.append(card);
  }
  if (!store.listGroups().length) box.append(el('p', 'hint', 'No groups yet.'));
}

/* ---------------- centre pane ---------------- */

function renderSteps(job) {
  const ol = $('step-list');
  ol.replaceChildren();
  job.steps.forEach((s, i) => {
    const li = el('li', `step${s.enabled === false ? ' disabled' : ''}`);
    const top = el('div', 'step-top');
    top.append(el('span', 'step-n', String(i + 1)));

    const kindLabel =
      s.kind === 'group' ? `group · ${(store.getGroup(s.groupId) || {}).name || 'deleted'}`
      : s.kind === 'job' ? `job · ${(store.getJob(s.jobId) || {}).name || 'deleted'}`
      : s.kind === 'tab' ? `tab · ${(store.getTab(s.groupId, s.tabId) || {}).label || 'deleted'}`
      : `url · ${s.label || s.url}`;
    top.append(el('span', `kind kind-${s.kind}`, s.kind));
    top.append(el('span', 'step-label', kindLabel.split(' · ')[1]));
    top.append(el('span', 'spacer'));

    const mk = (label, title, fn) => {
      const b = el('button', 'icon', label);
      b.type = 'button'; b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    top.append(
      mk('↑', 'Move up', () => { store.moveStep(job.id, s.id, -1); renderAll(); }),
      mk('↓', 'Move down', () => { store.moveStep(job.id, s.id, 1); renderAll(); }),
      mk(s.enabled === false ? '○' : '●', 'Enable or skip', () => { store.updateStep(job.id, s.id, { enabled: s.enabled === false }); renderAll(); }),
      mk('✕', 'Remove', () => { store.removeStep(job.id, s.id); renderAll(); })
    );
    li.append(top);

    const ins = el('textarea');
    ins.rows = 1;
    ins.placeholder = 'Override what to look for (optional)…';
    ins.value = s.instruction || '';
    ins.setAttribute('aria-label', 'Instruction override');
    ins.addEventListener('change', () => { store.updateStep(job.id, s.id, { instruction: ins.value }); renderAll(); });
    li.append(ins);
    ol.append(li);
  });
  $('step-count').textContent = `${job.steps.filter((s) => s.enabled !== false).length} of ${job.steps.length} active`;
}

function renderPlan(job) {
  const { plan, problems } = store.resolveJob(job.id);
  const ol = $('plan-list');
  ol.replaceChildren();
  for (const p of plan) {
    const li = el('li', 'planrow');
    li.append(el('span', 'step-n', String(p.order)));
    li.append(el('span', 'tabname', p.label));
    if (p.via.length) li.append(el('span', 'via', `← ${p.via.join(' / ')}`));
    li.append(el('span', 'spacer'));
    li.append(el('span', p.extractor ? 'tag tag-ok' : 'tag', p.extractor ? 'scripted' : 'needs Claude'));
    ol.append(li);
  }
  if (!plan.length) ol.append(el('li', 'hint', 'Nothing to run yet — add a step.'));

  const pb = $('problems');
  pb.replaceChildren();
  for (const p of problems) pb.append(el('p', 'problem', `${p.kind}: ${p.detail}`));
}

function renderCode(job) {
  const code = store.getJobCode(job.id) || {};
  for (const part of ['viewModel', 'api', 'view']) {
    const node = $(`code-${part}`);
    if (document.activeElement !== node) node.value = code[part] || '';
  }
}

function renderSchedule(job) {
  const s = job.schedule || {};
  $('sched-every').value = s.enabled ? s.every : '';
  $('sched-at').value = s.at || '08:00';
  $('sched-mins').value = s.minutes || 60;
  $('field-mins').hidden = $('sched-every').value !== 'interval';
  $('field-at').hidden = $('sched-every').value === 'interval' || !$('sched-every').value;
  const next = store.nextDue(job);
  $('sched-next').textContent = next ? `Next: ${next.toLocaleString()}` : 'Not scheduled.';
  $('sched-capability').textContent = ext.extStatus().installed
    ? 'The extension runner is installed, so this fires on time with no tab open.'
    : 'No extension runner installed, so a schedule only fires while this dashboard is open. Load extension/ in chrome://extensions to make it real.';
}

function renderEditor() {
  const job = current();
  $('job-empty').hidden = Boolean(job);
  $('job-editor').hidden = !job;
  if (!job) return;
  const bind = (id, key) => {
    const node = $(id);
    if (document.activeElement !== node) node.value = job[key] || '';
    node.onchange = () => { store.updateJob(job.id, { [key]: node.value }); renderJobs(); };
  };
  bind('job-name', 'name');
  bind('job-goal', 'goal');
  bind('job-context', 'context');
  renderSteps(job);
  renderPlan(job);
  renderCode(job);
  renderSchedule(job);
  renderView(job);
}

/* ---------------- right pane ---------------- */

async function renderView(job) {
  const box = $('view-frame');
  const code = store.getJobCode(job.id);
  const last = store.runsFor(job.id).find((r) => r.entries.length || r.data);
  // Assemble from the run's entries rather than trusting data stored before
  // the agent had recorded anything.
  const data = lastRunData || (last ? await assembleRun(store, job.id, last.id) : null);
  if (!code || !code.view) {
    box.replaceChildren(el('p', 'hint', 'No view saved. Ask Claude: “write a view for this job”.'));
    $('view-state').textContent = '';
    return;
  }
  if (!data) {
    box.replaceChildren(el('p', 'hint', 'No run data yet. Run the job once.'));
    $('view-state').textContent = '';
    return;
  }
  $('view-state').textContent = last ? short(last.startedAt) : 'live';
  renderViewFrame(box, code.view, data);
}

function renderMemory() {
  const box = $('memory');
  box.replaceChildren();
  if (memoryQuery) {
    const hits = store.searchMemory(memoryQuery, { limit: 30 });
    if (!hits.length) { box.append(el('p', 'hint', `Nothing matches “${memoryQuery}”.`)); return; }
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
  if (!runs.length) { box.append(el('p', 'hint', 'No runs yet.')); return; }
  for (const run of runs.slice(0, 10)) {
    const card = el('div', 'run');
    const head = el('div', 'run-head');
    head.append(el('span', null, `${short(run.startedAt)} · ${run.ranBy || 'manual'}`));
    head.append(el('span', run.finishedAt ? null : 'run-open', run.finishedAt ? `${run.entries.length} findings` : 'open'));
    card.append(head);
    if (run.summary) card.append(el('p', null, run.summary));
    for (const e of run.entries) {
      const row = el('div', 'entry');
      row.append(el('b', null, (e.source || 'step') + ': '));
      row.append(document.createTextNode(e.text || ''));
      if (e.viaExtractor) row.append(el('span', 'tag tag-ok', 'script'));
      card.append(row);
    }
    box.append(card);
  }
}

function renderActivity() {
  const ul = $('activity');
  ul.replaceChildren();
  if (!activity.length) { ul.append(el('li', 'hint', 'No tool calls yet.')); return; }
  for (const a of activity) ul.append(el('li', null, `${new Date(a.ts).toLocaleTimeString()}  ${a.name}  ${JSON.stringify(a.args)}`.slice(0, 200)));
}

function renderStats() {
  const s = store.stats();
  $('stats').textContent = `${s.jobs} jobs · ${s.tabs} tabs · ${s.extractors} scripts · ${s.runs} runs`;
}

function renderContract() {
  $('contract-count').textContent = `${tools.length} tools`;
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
  renderPalette();
  renderGroups();
  renderEditor();
  renderMemory();
  renderStats();
}

/* ---------------- actions ---------------- */

function openTabs(job) {
  const { plan } = store.resolveJob(job.id);
  const withUrl = plan.filter((p) => p.url);
  let blocked = 0;
  for (const p of withUrl) if (!window.open(p.url, '_blank', 'noopener')) blocked += 1;
  $('run-hint').textContent = blocked
    ? `${withUrl.length - blocked} of ${withUrl.length} opened — Chrome blocked ${blocked}. Allow pop-ups for this site, or let the runner do it.`
    : `Opened ${withUrl.length} tabs.`;
}

function wire() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
      document.querySelectorAll('.tabpane').forEach((p) => { p.hidden = p.dataset.pane !== btn.dataset.tab; });
    });
  });

  $('btn-new-job').addEventListener('click', async () => {
    const r = await call('create-job', { name: 'New job' });
    selectedId = r.job_id;
    renderAll();
    $('job-name').focus();
    $('job-name').select();
  });

  $('btn-new-group').addEventListener('click', () => {
    const name = prompt('Name for the new tab group?');
    if (name) { store.createGroup(name); renderAll(); }
  });

  $('btn-import-tabs').addEventListener('click', async () => {
    if (!ext.extStatus().installed) {
      alert('This page cannot read your tabs — no browser gives a page that power.\n\nLoad extension/ in chrome://extensions and it can, or ask Claude in Chrome to call import-open-tabs with the tabs it sees.');
      return;
    }
    const group = prompt('Put the open tabs in which group?', 'Open tabs');
    if (!group) return;
    const r = await call('import-open-tabs', { group });
    renderAll();
    alert(`Added ${r.added.length} tabs, skipped ${r.skipped} already there.`);
  });

  $('btn-delete-job').addEventListener('click', () => {
    const job = current();
    if (!job) return;
    const deps = store.dependents(job.id);
    const warn = deps.length ? `\n\n${deps.length} other job(s) include it: ${deps.map((d) => d.name).join(', ')}.` : '';
    if (!confirm(`Delete “${job.name}” and its ${store.runsFor(job.id).length} runs?${warn}`)) return;
    store.deleteJob(job.id);
    selectedId = store.listJobs()[0] ? store.listJobs()[0].id : null;
    renderAll();
  });

  $('btn-open-tabs').addEventListener('click', () => { const j = current(); if (j) openTabs(j); });

  $('btn-run').addEventListener('click', async () => {
    const job = current();
    if (!job) return;
    $('run-hint').textContent = 'Running…';
    const r = await call('run-job-now', { job: job.id });
    if (r.isError) { $('run-hint').textContent = r.content[0].text; return; }
    lastRunData = r.data;
    $('run-hint').textContent = `${r.collected.length} collected by script, ${r.needs_agent.length} need Claude.`
      + (r.needs_agent.length ? ' Ask Claude to finish the run and save an extractor for each.' : '');
    renderAll();
  });

  $('btn-copy-brief').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(briefText(current()));
      $('run-hint').textContent = 'Brief copied.';
    } catch { $('run-hint').textContent = 'Clipboard refused — select the plan above and copy by hand.'; }
  });

  $('btn-save-code').addEventListener('click', async () => {
    const job = current();
    if (!job) return;
    for (const [part, key] of [['view_model', 'viewModel'], ['api', 'api'], ['view', 'view']]) {
      await call('save-job-code', { job: job.id, part, code: $(`code-${key}`).value });
    }
    $('code-out').hidden = false;
    $('code-out').textContent = 'Saved.';
    renderEditor();
  });

  $('btn-test-api').addEventListener('click', async () => {
    const job = current();
    if (!job) return;
    const r = await call('test-code', { job: job.id, code: $('code-api').value });
    $('code-out').hidden = false;
    $('code-out').textContent = r.isError ? r.content[0].text : JSON.stringify(r.result, null, 2).slice(0, 4000);
    if (!r.isError) { lastRunData = r.result; renderView(job); }
  });

  $('sched-every').addEventListener('change', () => {
    $('field-mins').hidden = $('sched-every').value !== 'interval';
    $('field-at').hidden = $('sched-every').value === 'interval' || !$('sched-every').value;
  });

  $('btn-save-sched').addEventListener('click', async () => {
    const job = current();
    if (!job) return;
    const every = $('sched-every').value;
    if (!every) { store.setSchedule(job.id, null); await ext.syncSchedules(store.listJobs()); renderEditor(); return; }
    const r = await call('set-schedule', { job: job.id, every, at: $('sched-at').value, minutes: Number($('sched-mins').value), enabled: true });
    renderAll();
    $('sched-next').textContent = r.isError ? r.content[0].text : `Next: ${new Date(r.next).toLocaleString()} — ${r.note}`;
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
      alert(`Imported — ${n} jobs.`);
    } catch (e) { alert(`Import failed: ${e.message}`); }
    ev.target.value = '';
  });

  $('memory-search').addEventListener('input', (e) => { memoryQuery = e.target.value.trim(); renderMemory(); });

  store.subscribe(() => { renderJobs(); renderMemory(); renderStats(); pushToExtension(); });
}

/* ---------------- extension sync ---------------- */

let pushTimer = null;
function pushToExtension() {
  if (!ext.extStatus().installed) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => ext.writeExtensionState(store.state), 400);
}

async function pullFromExtension() {
  if (!ext.extStatus().installed) return;
  const state = await ext.readExtensionState();
  if (!state || !Array.isArray(state.jobs)) return;
  // The worker writes runs while no page is open; take its run list.
  const mineIds = new Set(store.state.runs.map((r) => r.id));
  const extra = (state.runs || []).filter((r) => !mineIds.has(r.id));
  if (extra.length) {
    store.state.runs = [...extra, ...store.state.runs].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    store.commit();
    renderAll();
  }
}

/* ---------------- boot ---------------- */

async function boot() {
  wire();
  renderContract();
  renderAll();

  const status = await publishTools(tools);
  const pill = $('mcp-pill');
  pill.textContent = `${status.tools.length} tools ready · ${status.native ? status.surface : 'page bridge'}`;
  pill.className = 'pill pill-ok';
  pill.title = status.native ? `Native on ${status.surface}` : 'Callable as window.claudeJobs.call(name, args)';

  const runner = await ext.detect();
  const rp = $('runner-pill');
  rp.textContent = runner.installed ? `runner ${runner.version}` : 'no runner — page only';
  rp.className = `pill ${runner.installed ? 'pill-ok' : 'pill-off'}`;
  rp.title = runner.installed
    ? 'Saved scripts run in their tabs, and schedules fire with no tab open.'
    : 'Load extension/ in chrome://extensions to run scripts and schedules without Claude.';

  if (runner.installed) {
    const state = await ext.readExtensionState();
    if (state && state.jobs && state.jobs.length) {
      store.state = state;
      selectedId = state.jobs[0].id;
      store.commit();
    } else {
      await ext.writeExtensionState(store.state);
    }
    await ext.syncSchedules(store.listJobs());
    setInterval(pullFromExtension, 20000);
    renderAll();
  }
}

boot();
