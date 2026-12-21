// store.js — all persistent state. Pure data + localStorage.
// Knows nothing about the DOM, nothing about WebMCP.
//
// Three composable pieces:
//   tab group  a named set of tabs (url + optional extractor), reusable
//   job        an ordered list of steps
//   step       one of: a tab from a group, a whole group, another job, or a
//              one-off url. So jobs compose groups, tabs and other jobs.

const KEY = 'claude-jobs/v3';
const LEGACY_KEYS = ['claude-jobs/v2'];
const MAX_DEPTH = 6;

export const uid = (p = 'id') => `${p}_${Math.random().toString(36).slice(2, 9)}`;
const nowISO = () => new Date().toISOString();

// Only a starting point — every one of these is editable and deletable,
// and the user adds their own tabs and groups.
const STARTER_TABS = [
  { name: 'Mail',       url: 'https://outlook.office.com/mail/',             note: 'Unread since last run; anything addressed directly to me.' },
  { name: 'Teams',      url: 'https://teams.microsoft.com/v2/',              note: 'Unread channel posts and DMs; @mentions first.' },
  { name: 'Jira board', url: 'https://jira.atlassian.com/',                  note: 'My open issues, anything blocked, anything due.' },
  { name: 'GitHub',     url: 'https://github.com/notifications',             note: 'Review requests, failing CI, comments on my PRs.' },
];

function seedState() {
  const group = {
    id: uid('grp'),
    name: 'Work',
    tabs: STARTER_TABS.map((t) => ({ id: uid('tab'), label: t.name, url: t.url, note: t.note, extractor: null })),
  };
  const job = {
    id: uid('job'),
    name: 'Morning catch-up',
    goal: 'Tell me what changed across my work surfaces overnight, and what needs me today.',
    context:
      'I care about blockers and things waiting on me. Skip newsletters, automated build mail and FYI-only threads. ' +
      'Group the digest by surface, then give one combined "needs me today" list, most urgent first.',
    tags: ['daily'],
    steps: [{ id: uid('step'), kind: 'group', groupId: group.id, instruction: '', enabled: true }],
    createdAt: nowISO(),
    updatedAt: nowISO(),
  };
  return { version: 3, groups: [group], jobs: [job], runs: [] };
}

// v2 had fixed {source, url, instruction} steps and no groups.
function migrateV2(old) {
  const group = { id: uid('grp'), name: 'Imported', tabs: [] };
  const jobs = (old.jobs || []).map((j) => ({
    id: j.id,
    name: j.name,
    goal: j.goal || '',
    context: j.context || '',
    tags: j.tags || [],
    createdAt: j.createdAt || nowISO(),
    updatedAt: nowISO(),
    steps: (j.steps || []).map((s) => {
      const tab = { id: uid('tab'), label: s.source || 'Tab', url: s.url || '', note: s.instruction || '', extractor: null };
      group.tabs.push(tab);
      return { id: s.id || uid('step'), kind: 'tab', groupId: group.id, tabId: tab.id, instruction: '', enabled: s.enabled !== false };
    }),
  }));
  return { version: 3, groups: [group], jobs, runs: old.runs || [] };
}

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.jobs)) {
        parsed.groups = Array.isArray(parsed.groups) ? parsed.groups : [];
        parsed.runs = Array.isArray(parsed.runs) ? parsed.runs : [];
        return parsed;
      }
    }
    for (const k of LEGACY_KEYS) {
      const legacy = localStorage.getItem(k);
      if (legacy) return migrateV2(JSON.parse(legacy));
    }
  } catch (e) {
    console.warn('[claude-jobs] could not read saved state:', e);
  }
  return seedState();
}

export class Store {
  constructor() {
    this.state = load();
    this.listeners = new Set();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  commit() {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.state));
    } catch (e) {
      console.warn('[claude-jobs] could not persist:', e);
    }
    this.listeners.forEach((fn) => fn(this.state));
  }

  /* ---------------- tab groups ---------------- */

  listGroups() { return this.state.groups; }
  getGroup(id) { return this.state.groups.find((g) => g.id === id) || null; }

  findGroup(idOrName) {
    const n = String(idOrName || '').toLowerCase().trim();
    return (
      this.getGroup(idOrName) ||
      this.state.groups.find((g) => g.name.toLowerCase() === n) ||
      this.state.groups.find((g) => g.name.toLowerCase().includes(n)) ||
      null
    );
  }

  createGroup(name = 'New group') {
    const g = { id: uid('grp'), name, tabs: [] };
    this.state.groups.push(g);
    this.commit();
    return g;
  }

  renameGroup(id, name) {
    const g = this.getGroup(id);
    if (g) { g.name = name; this.commit(); }
    return g;
  }

  deleteGroup(id) {
    this.state.groups = this.state.groups.filter((g) => g.id !== id);
    // Steps pointing at it are left in place and resolve as a problem, so a
    // delete is visible rather than silently shrinking every job that used it.
    this.commit();
  }

  addTab(groupId, { label, url, note = '', extractor = null } = {}) {
    const g = this.getGroup(groupId);
    if (!g) return null;
    const tab = { id: uid('tab'), label: label || url || 'Tab', url: url || '', note, extractor };
    g.tabs.push(tab);
    this.commit();
    return tab;
  }

  // Add many at once without duplicating a url already in the group.
  addTabs(groupId, tabs = []) {
    const g = this.getGroup(groupId);
    if (!g) return { added: [], skipped: 0 };
    const have = new Set(g.tabs.map((t) => t.url));
    const added = [];
    for (const t of tabs) {
      if (!t || !t.url || have.has(t.url)) continue;
      have.add(t.url);
      const tab = { id: uid('tab'), label: t.label || t.title || t.url, url: t.url, note: t.note || '', extractor: null };
      g.tabs.push(tab);
      added.push(tab);
    }
    this.commit();
    return { added, skipped: tabs.length - added.length };
  }

  getTab(groupId, tabId) {
    const g = this.getGroup(groupId);
    return g ? g.tabs.find((t) => t.id === tabId) || null : null;
  }

  // Find a tab anywhere, by id, label or url.
  findTab(needle) {
    const n = String(needle || '').toLowerCase().trim();
    for (const g of this.state.groups) {
      const hit =
        g.tabs.find((t) => t.id === needle) ||
        g.tabs.find((t) => t.label.toLowerCase() === n) ||
        g.tabs.find((t) => t.url.toLowerCase() === n) ||
        g.tabs.find((t) => t.label.toLowerCase().includes(n));
      if (hit) return { group: g, tab: hit };
    }
    return null;
  }

  updateTab(groupId, tabId, patch) {
    const tab = this.getTab(groupId, tabId);
    if (!tab) return null;
    Object.assign(tab, patch);
    this.commit();
    return tab;
  }

  removeTab(groupId, tabId) {
    const g = this.getGroup(groupId);
    if (!g) return;
    g.tabs = g.tabs.filter((t) => t.id !== tabId);
    this.commit();
  }

  /* ---------------- extractors ----------------
     An extractor is JavaScript that runs in the target tab and returns
     structured data, so a run does not need the page read in full every
     time. The dashboard stores it; it cannot run it (cross-origin) — the
     agent fetches it and runs it in that tab. */

  setExtractor(groupId, tabId, { code, note = '' }) {
    const tab = this.getTab(groupId, tabId);
    if (!tab) return null;
    tab.extractor = { code, note, updatedAt: nowISO(), lastRunAt: tab.extractor ? tab.extractor.lastRunAt : null, lastOk: tab.extractor ? tab.extractor.lastOk : null };
    this.commit();
    return tab.extractor;
  }

  noteExtractorRun(groupId, tabId, ok) {
    const tab = this.getTab(groupId, tabId);
    if (!tab || !tab.extractor) return;
    tab.extractor.lastRunAt = nowISO();
    tab.extractor.lastOk = Boolean(ok);
    this.commit();
  }

  /* ---------------- jobs ---------------- */

  listJobs() { return this.state.jobs; }
  getJob(id) { return this.state.jobs.find((j) => j.id === id) || null; }

  findJob(idOrName) {
    const n = String(idOrName || '').toLowerCase().trim();
    return (
      this.getJob(idOrName) ||
      this.state.jobs.find((j) => j.name.toLowerCase() === n) ||
      this.state.jobs.find((j) => j.name.toLowerCase().includes(n)) ||
      null
    );
  }

  createJob({ name, goal = '', context = '', tags = [], steps = [] } = {}) {
    const job = {
      id: uid('job'),
      name: name || 'Untitled job',
      goal, context, tags,
      steps: steps.map((s) => this.#normalizeStep(s)).filter(Boolean),
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };
    this.state.jobs.push(job);
    this.commit();
    return job;
  }

  #normalizeStep(s = {}) {
    const base = { id: uid('step'), enabled: s.enabled !== false, instruction: s.instruction || '' };
    if (s.kind === 'group' || s.group) {
      const g = s.groupId ? this.getGroup(s.groupId) : this.findGroup(s.group);
      return g ? { ...base, kind: 'group', groupId: g.id } : null;
    }
    if (s.kind === 'job' || s.include) {
      const j = s.jobId ? this.getJob(s.jobId) : this.findJob(s.include);
      return j ? { ...base, kind: 'job', jobId: j.id } : null;
    }
    if (s.kind === 'tab' || s.tab) {
      const hit = s.tabId && s.groupId ? { group: this.getGroup(s.groupId), tab: this.getTab(s.groupId, s.tabId) } : this.findTab(s.tab);
      return hit && hit.tab ? { ...base, kind: 'tab', groupId: hit.group.id, tabId: hit.tab.id } : null;
    }
    if (s.url) return { ...base, kind: 'url', label: s.label || s.source || s.url, url: s.url, extractor: null };
    return null;
  }

  addStep(jobId, spec) {
    const job = this.getJob(jobId);
    if (!job) return null;
    const step = this.#normalizeStep(spec);
    if (!step) return null;
    job.steps.push(step);
    job.updatedAt = nowISO();
    this.commit();
    return step;
  }

  updateJob(id, patch) {
    const job = this.getJob(id);
    if (!job) return null;
    Object.assign(job, patch, { updatedAt: nowISO() });
    this.commit();
    return job;
  }

  deleteJob(id) {
    this.state.jobs = this.state.jobs.filter((j) => j.id !== id);
    this.state.runs = this.state.runs.filter((r) => r.jobId !== id);
    this.commit();
  }

  // Which jobs include this one — so a delete can warn instead of surprising.
  dependents(jobId) {
    return this.state.jobs.filter((j) => j.steps.some((s) => s.kind === 'job' && s.jobId === jobId));
  }

  updateStep(jobId, stepId, patch) {
    const job = this.getJob(jobId);
    const step = job && job.steps.find((s) => s.id === stepId);
    if (!step) return null;
    Object.assign(step, patch);
    job.updatedAt = nowISO();
    this.commit();
    return step;
  }

  removeStep(jobId, stepId) {
    const job = this.getJob(jobId);
    if (!job) return;
    job.steps = job.steps.filter((s) => s.id !== stepId);
    job.updatedAt = nowISO();
    this.commit();
  }

  moveStep(jobId, stepId, delta) {
    const job = this.getJob(jobId);
    if (!job) return;
    const i = job.steps.findIndex((s) => s.id === stepId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= job.steps.length) return;
    [job.steps[i], job.steps[j]] = [job.steps[j], job.steps[i]];
    job.updatedAt = nowISO();
    this.commit();
  }

  /* ---------------- resolution ----------------
     Flattens a job's steps — expanding whole groups and included jobs — into
     one ordered plan of concrete tabs. Every entry carries where it came
     from, so the agent and the user can both see why a step is in the list.
     Cycles are reported, never followed. */

  resolveJob(jobId, { depth = 0, ancestry = [], via = [], path = [] } = {}) {
    const job = this.getJob(jobId);
    const out = { plan: [], contexts: [], problems: [] };
    if (!job) {
      out.problems.push({ kind: 'missing-job', detail: String(jobId), via });
      return out;
    }
    if (ancestry.includes(jobId)) {
      out.problems.push({ kind: 'cycle', detail: `“${job.name}” includes itself through ${via.join(' → ') || 'a loop'}`, via });
      return out;
    }
    if (depth > MAX_DEPTH) {
      out.problems.push({ kind: 'too-deep', detail: `Stopped at ${MAX_DEPTH} levels of includes.`, via });
      return out;
    }
    if (job.context) out.contexts.push({ job: job.name, context: job.context });

    for (const step of job.steps) {
      if (step.enabled === false) continue;
      const here = path.concat(step.id);
      const ref = here.join('/');

      if (step.kind === 'url') {
        out.plan.push({
          ref, label: step.label || step.url, url: step.url,
          instruction: step.instruction || '',
          extractor: step.extractor ? step.extractor.code : null,
          via, originJobId: job.id, originStepId: step.id,
        });
        continue;
      }

      if (step.kind === 'tab') {
        const tab = this.getTab(step.groupId, step.tabId);
        const group = this.getGroup(step.groupId);
        if (!tab) {
          out.problems.push({ kind: 'missing-tab', detail: `A step of “${job.name}” points at a tab that was deleted.`, ref, via });
          continue;
        }
        out.plan.push({
          ref, label: tab.label, url: tab.url,
          instruction: step.instruction || tab.note || '',
          extractor: tab.extractor ? tab.extractor.code : null,
          via: group ? via.concat(group.name) : via,
          groupId: step.groupId, tabId: tab.id,
          originJobId: job.id, originStepId: step.id,
        });
        continue;
      }

      if (step.kind === 'group') {
        const group = this.getGroup(step.groupId);
        if (!group) {
          out.problems.push({ kind: 'missing-group', detail: `A step of “${job.name}” points at a group that was deleted.`, ref, via });
          continue;
        }
        if (!group.tabs.length) out.problems.push({ kind: 'empty-group', detail: `Group “${group.name}” has no tabs yet.`, ref, via });
        for (const tab of group.tabs) {
          out.plan.push({
            ref: here.concat(tab.id).join('/'),
            label: tab.label, url: tab.url,
            instruction: step.instruction || tab.note || '',
            extractor: tab.extractor ? tab.extractor.code : null,
            via: via.concat(group.name),
            groupId: group.id, tabId: tab.id,
            originJobId: job.id, originStepId: step.id,
          });
        }
        continue;
      }

      if (step.kind === 'job') {
        const child = this.getJob(step.jobId);
        const sub = this.resolveJob(step.jobId, {
          depth: depth + 1,
          ancestry: ancestry.concat(jobId),
          via: via.concat(child ? child.name : 'missing job'),
          path: here,
        });
        out.plan.push(...sub.plan);
        out.contexts.push(...sub.contexts);
        out.problems.push(...sub.problems);
      }
    }

    out.plan.forEach((p, i) => { p.order = i + 1; });
    return out;
  }

  /* ---------------- runs and memory ---------------- */

  startRun(jobId) {
    const job = this.getJob(jobId);
    if (!job) return null;
    const run = { id: uid('run'), jobId, jobName: job.name, startedAt: nowISO(), finishedAt: null, entries: [], summary: '' };
    this.state.runs.unshift(run);
    this.commit();
    return run;
  }

  latestRun(jobId) { return this.state.runs.find((r) => r.jobId === jobId) || null; }
  openRun(jobId) { return this.state.runs.find((r) => r.jobId === jobId && !r.finishedAt) || null; }
  runsFor(jobId) { return this.state.runs.filter((r) => r.jobId === jobId); }

  recordEntry(runId, { source = '', text = '', data = null, ref = null, viaExtractor = false }) {
    const run = this.state.runs.find((r) => r.id === runId);
    if (!run) return null;
    const entry = { id: uid('e'), ref, source, text, data, viaExtractor, ts: nowISO() };
    run.entries.push(entry);
    this.commit();
    return entry;
  }

  finishRun(runId, summary = '') {
    const run = this.state.runs.find((r) => r.id === runId);
    if (!run) return null;
    run.finishedAt = nowISO();
    run.summary = summary;
    this.commit();
    return run;
  }

  searchMemory(query, { jobId = null, limit = 20 } = {}) {
    const q = String(query || '').toLowerCase().trim();
    const hits = [];
    for (const run of this.state.runs) {
      if (jobId && run.jobId !== jobId) continue;
      if (q && run.summary.toLowerCase().includes(q)) {
        hits.push({ kind: 'summary', job: run.jobName, runId: run.id, ts: run.startedAt, text: run.summary });
      }
      for (const e of run.entries) {
        const hay = `${e.text} ${e.source} ${e.data ? JSON.stringify(e.data) : ''}`.toLowerCase();
        if (!q || hay.includes(q)) {
          hits.push({ kind: 'entry', job: run.jobName, runId: run.id, ts: e.ts, source: e.source, text: e.text, data: e.data });
        }
      }
      if (hits.length >= limit) break;
    }
    return hits.slice(0, limit);
  }

  stats() {
    const runs = this.state.runs;
    return {
      jobs: this.state.jobs.length,
      groups: this.state.groups.length,
      tabs: this.state.groups.reduce((n, g) => n + g.tabs.length, 0),
      extractors: this.state.groups.reduce((n, g) => n + g.tabs.filter((t) => t.extractor && t.extractor.code).length, 0),
      runs: runs.length,
      entries: runs.reduce((n, r) => n + r.entries.length, 0),
    };
  }

  exportJSON() { return JSON.stringify(this.state, null, 2); }

  importJSON(text, { merge = false } = {}) {
    const incoming = JSON.parse(text);
    if (!incoming || !Array.isArray(incoming.jobs)) throw new Error('Not a jobs export: no jobs array.');
    const next = incoming.version === 3 ? incoming : migrateV2(incoming);
    if (merge) {
      const haveG = new Set(this.state.groups.map((g) => g.id));
      (next.groups || []).forEach((g) => { if (!haveG.has(g.id)) this.state.groups.push(g); });
      const haveJ = new Set(this.state.jobs.map((j) => j.id));
      next.jobs.forEach((j) => { if (!haveJ.has(j.id)) this.state.jobs.push(j); });
      (next.runs || []).forEach((r) => this.state.runs.push(r));
      this.state.runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    } else {
      this.state = { version: 3, groups: next.groups || [], jobs: next.jobs, runs: next.runs || [] };
    }
    this.commit();
    return this.state.jobs.length;
  }
}
