// resolve.js — pure composition logic, shared by the cockpit and the
// extension's background worker so a job means exactly one thing in both.
//
// Flattens a job's steps — expanding whole tab groups and included jobs —
// into one ordered plan of concrete tabs. Every entry says where it came
// from. Cycles are reported, never followed.

export const MAX_DEPTH = 6;

const getJob = (state, id) => (state.jobs || []).find((j) => j.id === id) || null;
const getGroup = (state, id) => (state.groups || []).find((g) => g.id === id) || null;
const getTab = (state, groupId, tabId) => {
  const g = getGroup(state, groupId);
  return g ? g.tabs.find((t) => t.id === tabId) || null : null;
};

export function resolvePlan(state, jobId, { depth = 0, ancestry = [], via = [], path = [] } = {}) {
  const job = getJob(state, jobId);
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

  for (const step of job.steps || []) {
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
    } else if (step.kind === 'tab') {
      const tab = getTab(state, step.groupId, step.tabId);
      const group = getGroup(state, step.groupId);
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
    } else if (step.kind === 'group') {
      const group = getGroup(state, step.groupId);
      if (!group) {
        out.problems.push({ kind: 'missing-group', detail: `A step of “${job.name}” points at a group that was deleted.`, ref, via });
        continue;
      }
      if (!group.tabs.length) {
        out.problems.push({ kind: 'empty-group', detail: `Group “${group.name}” has no tabs yet.`, ref, via });
      }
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
    } else if (step.kind === 'job') {
      const child = getJob(state, step.jobId);
      const sub = resolvePlan(state, step.jobId, {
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

/** Next scheduled fire time for a job, or null. Shared so the extension's
 *  alarms and the cockpit's "due" badge never disagree. */
export function nextDue(job, from = new Date()) {
  const s = job && job.schedule;
  if (!s || !s.enabled) return null;
  if (s.every === 'interval') {
    const mins = Math.max(5, Number(s.minutes) || 60);
    const base = s.lastFiredAt ? new Date(s.lastFiredAt) : from;
    return new Date(base.getTime() + mins * 60000);
  }
  const [hh, mm] = String(s.at || '08:00').split(':').map(Number);
  const days = s.every === 'weekdays' ? [1, 2, 3, 4, 5]
    : s.every === 'weekly' ? (s.days || [1])
    : [0, 1, 2, 3, 4, 5, 6];
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i, hh || 8, mm || 0, 0, 0);
    if (d <= from) continue;
    if (days.includes(d.getDay())) return d;
  }
  return null;
}
