// runner.js — executing a job.
//
// A run has three phases, and which of them can happen depends on what is
// installed:
//   collect   run each step's extractor in its tab   → extension only
//   assemble  job.code.api turns step data into the view model → sandbox
//   render    job.code.view turns the view model into HTML      → sandbox
//
// Steps with no extractor, and every step when the extension is absent, are
// returned as `needsAgent` — work for Claude in Chrome to do by reading the
// page, exactly as before. Nothing silently does nothing.

import { runSandboxed } from './sandbox.js';
import { extStatus, runExtractor } from './ext.js';

export async function runJob(store, jobId, { via = 'manual', onProgress = () => {} } = {}) {
  const job = store.getJob(jobId);
  if (!job) return { ok: false, error: `No job ${jobId}` };

  const { plan, problems, contexts } = store.resolveJob(jobId);
  const run = store.startRun(jobId);
  run.ranBy = via;

  const collected = [];
  const needsAgent = [];
  const haveExtension = extStatus().installed;

  for (const step of plan) {
    onProgress({ phase: 'collect', step });
    if (!step.extractor || !haveExtension) {
      needsAgent.push({
        ref: step.ref, label: step.label, url: step.url,
        instruction: step.instruction,
        why: !step.extractor ? 'no extractor saved for this tab yet' : 'extension not installed',
      });
      continue;
    }
    const res = await runExtractor({ url: step.url, code: step.extractor, label: step.label });
    if (res.ok) {
      collected.push({ ref: step.ref, label: step.label, url: step.url, data: res.result.value });
      store.recordEntry(run.id, {
        ref: step.ref, source: step.label, viaExtractor: true,
        data: res.result.value,
        text: summarise(res.result.value),
      });
      if (step.groupId && step.tabId) store.noteExtractorRun(step.groupId, step.tabId, true);
    } else {
      needsAgent.push({ ref: step.ref, label: step.label, url: step.url, instruction: step.instruction, why: `extractor failed: ${res.error}` });
      if (step.groupId && step.tabId) store.noteExtractorRun(step.groupId, step.tabId, false);
    }
  }

  // assemble — the job's own api turns raw step data into its view model
  let data = { job: job.name, at: new Date().toISOString(), steps: collected };
  const api = (job.code && job.code.api) || '';
  if (api.trim() && collected.length) {
    onProgress({ phase: 'assemble' });
    const res = await runSandboxed(api, { steps: collected, contexts, job: { name: job.name, goal: job.goal } });
    if (res.ok) data = res.value;
    else problems.push({ kind: 'api-failed', detail: res.error });
  }

  store.finishRun(run.id, '', data);
  return { ok: true, runId: run.id, data, collected, needsAgent, problems, plan };
}

/**
 * Run a job's api over the entries a run has collected so far and return the
 * view model. Used after extractors run, and again after the agent records
 * findings by hand — otherwise a run assembled before the agent worked would
 * keep showing the empty shape.
 */
export async function assembleRun(store, jobId, runId) {
  const job = store.getJob(jobId);
  const run = store.runsFor(jobId).find((x) => x.id === runId);
  if (!job || !run) return null;
  const api = (job.code && job.code.api) || '';
  const steps = run.entries.map((e) => ({ ref: e.ref, label: e.source, data: e.data }));
  if (!api.trim()) return { job: job.name, at: run.startedAt, steps };
  const res = await runSandboxed(api, { steps, contexts: store.resolveJob(jobId).contexts, job: { name: job.name, goal: job.goal } });
  return res.ok ? res.value : { error: res.error, steps };
}

function summarise(value) {
  if (value == null) return '(nothing)';
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? '' : 's'}`;
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    return keys.length ? `{${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ', …' : ''}}` : '(empty)';
  }
  return String(value).slice(0, 160);
}
