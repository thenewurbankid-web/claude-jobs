// store.js — all persistent state for the jobs dashboard.
// Pure data + localStorage. Knows nothing about the DOM or about WebMCP.

const KEY = 'claude-jobs/v2';

export const uid = (p = 'id') => `${p}_${Math.random().toString(36).slice(2, 9)}`;
const nowISO = () => new Date().toISOString();

// A source is a place a step reads from. url is where the agent should go.
export const SOURCE_PRESETS = [
  { id: 'mail',   name: 'Mail',        url: 'https://outlook.office.com/mail/',               hint: 'Unread since last run; anything addressed directly to me.' },
  { id: 'teams',  name: 'Teams',       url: 'https://teams.microsoft.com/v2/',                hint: 'Unread channel posts and DMs; @mentions first.' },
  { id: 'jira',   name: 'Jira board',  url: 'https://jira.atlassian.com/',                    hint: 'My open issues, anything moved to blocked, anything due.' },
  { id: 'github', name: 'GitHub',      url: 'https://github.com/notifications',               hint: 'Review requests, failing CI, comments on my PRs.' },
  { id: 'cal',    name: 'Calendar',    url: 'https://outlook.office.com/calendar/view/day',   hint: "Today's meetings and anything needing prep." },
];

function seedState() {
  const stepsFor = ['mail', 'teams', 'jira', 'github'].map((sid) => {
    const p = SOURCE_PRESETS.find((s) => s.id === sid);
    return { id: uid('step'), source: p.name, url: p.url, instruction: p.hint, enabled: true };
  });
  return {
    version: 2,
    jobs: [
      {
        id: uid('job'),
        name: 'Morning catch-up',
        goal: 'Tell me what changed across my work surfaces overnight, and what needs me today.',
        tags: ['daily', 'digest'],
        steps: stepsFor,
        context:
          'I care about blockers and things waiting on me. Skip newsletters, automated build mail and FYI-only threads. ' +
          'Group the digest by surface, then give one combined "needs me today" list, most urgent first.',
        createdAt: nowISO(),
        updatedAt: nowISO(),
      },
    ],
    runs: [],
  };
}

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return seedState();
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.jobs)) return seedState();
    parsed.runs = Array.isArray(parsed.runs) ? parsed.runs : [];
    return parsed;
  } catch {
    return seedState();
  }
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

  // ---- jobs -------------------------------------------------------------
  listJobs() {
    return this.state.jobs;
  }

  getJob(id) {
    return this.state.jobs.find((j) => j.id === id) || null;
  }

  findJob(idOrName) {
    const needle = String(idOrName || '').toLowerCase().trim();
    return (
      this.state.jobs.find((j) => j.id === idOrName) ||
      this.state.jobs.find((j) => j.name.toLowerCase() === needle) ||
      this.state.jobs.find((j) => j.name.toLowerCase().includes(needle)) ||
      null
    );
  }

  createJob({ name, goal = '', context = '', tags = [], steps = [] } = {}) {
    const job = {
      id: uid('job'),
      name: name || 'Untitled job',
      goal,
      context,
      tags,
      steps: steps.map((s) => ({
        id: uid('step'),
        source: s.source || 'Web',
        url: s.url || '',
        instruction: s.instruction || '',
        enabled: s.enabled !== false,
      })),
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };
    this.state.jobs.push(job);
    this.commit();
    return job;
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

  addStep(jobId, step = {}) {
    const job = this.getJob(jobId);
    if (!job) return null;
    const s = {
      id: uid('step'),
      source: step.source || 'Web',
      url: step.url || '',
      instruction: step.instruction || '',
      enabled: true,
    };
    job.steps.push(s);
    job.updatedAt = nowISO();
    this.commit();
    return s;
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

  // ---- runs and memory ---------------------------------------------------
  startRun(jobId) {
    const job = this.getJob(jobId);
    if (!job) return null;
    const run = {
      id: uid('run'),
      jobId,
      jobName: job.name,
      startedAt: nowISO(),
      finishedAt: null,
      entries: [],
      summary: '',
    };
    this.state.runs.unshift(run);
    this.commit();
    return run;
  }

  latestRun(jobId) {
    return this.state.runs.find((r) => r.jobId === jobId) || null;
  }

  openRun(jobId) {
    return this.state.runs.find((r) => r.jobId === jobId && !r.finishedAt) || null;
  }

  runsFor(jobId) {
    return this.state.runs.filter((r) => r.jobId === jobId);
  }

  recordEntry(runId, { source = '', text = '', stepId = null }) {
    const run = this.state.runs.find((r) => r.id === runId);
    if (!run) return null;
    const entry = { id: uid('e'), stepId, source, text, ts: nowISO() };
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

  // Recall across every past run of every job.
  searchMemory(query, { jobId = null, limit = 20 } = {}) {
    const q = String(query || '').toLowerCase().trim();
    const hits = [];
    for (const run of this.state.runs) {
      if (jobId && run.jobId !== jobId) continue;
      const inSummary = q && run.summary.toLowerCase().includes(q);
      if (inSummary) {
        hits.push({ kind: 'summary', job: run.jobName, runId: run.id, ts: run.startedAt, text: run.summary });
      }
      for (const e of run.entries) {
        if (!q || e.text.toLowerCase().includes(q) || e.source.toLowerCase().includes(q)) {
          hits.push({ kind: 'entry', job: run.jobName, runId: run.id, ts: e.ts, source: e.source, text: e.text });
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
      runs: runs.length,
      entries: runs.reduce((n, r) => n + r.entries.length, 0),
      lastRunAt: runs.length ? runs[0].startedAt : null,
    };
  }

  // ---- portability -------------------------------------------------------
  exportJSON() {
    return JSON.stringify(this.state, null, 2);
  }

  importJSON(text, { merge = false } = {}) {
    const incoming = JSON.parse(text);
    if (!incoming || !Array.isArray(incoming.jobs)) throw new Error('Not a jobs export: no jobs array.');
    if (merge) {
      const have = new Set(this.state.jobs.map((j) => j.id));
      incoming.jobs.forEach((j) => { if (!have.has(j.id)) this.state.jobs.push(j); });
      (incoming.runs || []).forEach((r) => this.state.runs.push(r));
      this.state.runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    } else {
      this.state = { version: 2, jobs: incoming.jobs, runs: incoming.runs || [] };
    }
    this.commit();
    return this.state.jobs.length;
  }
}
