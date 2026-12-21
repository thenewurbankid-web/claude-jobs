// tools.js — the agent-facing layer: every capability the dashboard offers
// an AI agent, defined once, independent of how it gets published
// (WebMCP surface, window bridge, or the on-page tool list).

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

const jobBrief = (store, job, { memoryDepth = 3 } = {}) => ({
  id: job.id,
  name: job.name,
  goal: job.goal,
  standing_context: job.context,
  steps: job.steps
    .filter((s) => s.enabled !== false)
    .map((s, i) => ({ order: i + 1, step_id: s.id, source: s.source, url: s.url, instruction: s.instruction })),
  recent_runs: store.runsFor(job.id).slice(0, memoryDepth).map((r) => ({
    run_id: r.id,
    started: r.startedAt,
    finished: r.finishedAt,
    summary: r.summary,
    findings: r.entries.map((e) => ({ source: e.source, text: e.text })),
  })),
});

export function buildTools(store, { onToolCall = () => {} } = {}) {
  const defs = [
    {
      name: 'list-jobs',
      description:
        'List every saved job on this dashboard. A job is an over-arching task made of ordered steps, each step reading one surface (Mail, Teams, Jira board, GitHub, ...). Call this first to see what the user has saved.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () =>
        ok({
          jobs: store.listJobs().map((j) => ({
            id: j.id,
            name: j.name,
            goal: j.goal,
            tags: j.tags,
            steps: j.steps.length,
            sources: j.steps.map((s) => s.source),
            last_run: (store.latestRun(j.id) || {}).startedAt || null,
          })),
        }),
    },
    {
      name: 'get-job',
      description:
        'Get one job in full: its goal, standing context, every step with the URL to open and what to look for there, and the findings from its most recent runs. Use this to brief yourself before doing the work.',
      inputSchema: {
        type: 'object',
        properties: {
          job: { type: 'string', description: 'Job id or name (a partial name matches).' },
          memory_depth: { type: 'integer', description: 'How many past runs to include. Default 3.' },
        },
        required: ['job'],
      },
      execute: async ({ job, memory_depth }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}". Call list-jobs to see what exists.`);
        return ok(jobBrief(store, found, { memoryDepth: memory_depth || 3 }));
      },
    },
    {
      name: 'start-job',
      description:
        'Begin a run of a job. Opens a new run in the dashboard memory and returns the ordered steps to work through, plus the standing context and what previous runs found (so you can report only what changed). Navigate to each step URL yourself, then call record-step-result per step, then finish-job.',
      inputSchema: {
        type: 'object',
        properties: { job: { type: 'string', description: 'Job id or name.' } },
        required: ['job'],
      },
      annotations: { readOnlyHint: false },
      execute: async ({ job }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const existing = store.openRun(found.id);
        const run = existing || store.startRun(found.id);
        return ok({
          run_id: run.id,
          resumed: Boolean(existing),
          ...jobBrief(store, found),
          next: 'Open each step URL in order, then call record-step-result with the run_id and step_id, then finish-job.',
        });
      },
    },
    {
      name: 'record-step-result',
      description:
        'Write what you found at one step of a running job into the dashboard memory. Call it once per step, as you finish that step, so nothing is lost if the run stops early.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: { type: 'string', description: 'The run_id returned by start-job.' },
          step_id: { type: 'string', description: 'The step_id this finding came from.' },
          source: { type: 'string', description: 'Surface name, e.g. Mail or Jira board.' },
          finding: { type: 'string', description: 'What you found. Be specific; this is what the next run compares against.' },
        },
        required: ['run_id', 'finding'],
      },
      annotations: { readOnlyHint: false },
      execute: async ({ run_id, step_id, source, finding }) => {
        const entry = store.recordEntry(run_id, { stepId: step_id || null, source: source || '', text: finding });
        if (!entry) return fail(`No run with id "${run_id}". Call start-job first.`);
        return ok({ recorded: true, entry_id: entry.id, at: entry.ts });
      },
    },
    {
      name: 'finish-job',
      description:
        'Close a run and store the combined digest you are about to give the user. The summary becomes long-term memory: the next run of this job reads it to report only what changed.',
      inputSchema: {
        type: 'object',
        properties: {
          run_id: { type: 'string' },
          summary: { type: 'string', description: 'The combined digest across all steps, and what needs the user today.' },
        },
        required: ['run_id', 'summary'],
      },
      annotations: { readOnlyHint: false },
      execute: async ({ run_id, summary }) => {
        const run = store.finishRun(run_id, summary);
        if (!run) return fail(`No run with id "${run_id}".`);
        return ok({ finished: true, run_id: run.id, entries: run.entries.length, finished_at: run.finishedAt });
      },
    },
    {
      name: 'search-memory',
      description:
        'Search everything past runs of every job recorded — findings and digests. Use it to answer "did this come up before?" or to pick up where a previous run left off.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to look for. Empty returns the most recent entries.' },
          job: { type: 'string', description: 'Optional: restrict to one job id or name.' },
          limit: { type: 'integer' },
        },
      },
      execute: async ({ query = '', job, limit }) => {
        const scope = job ? store.findJob(job) : null;
        if (job && !scope) return fail(`No job matching "${job}".`);
        return ok({ query, hits: store.searchMemory(query, { jobId: scope ? scope.id : null, limit: limit || 20 }) });
      },
    },
    {
      name: 'create-job',
      description:
        'Save a new over-arching job on the dashboard, with its ordered steps. Use this when the user describes a routine they want to keep ("every morning, check my mail, Teams, the board and GitHub").',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          goal: { type: 'string', description: 'What the job is for, in the user’s own terms.' },
          context: { type: 'string', description: 'Standing preferences that apply every run.' },
          steps: {
            type: 'array',
            description: 'Ordered steps. One per surface to read.',
            items: {
              type: 'object',
              properties: {
                source: { type: 'string', description: 'Surface name, e.g. Mail.' },
                url: { type: 'string', description: 'Where to go for this step.' },
                instruction: { type: 'string', description: 'What to look for there.' },
              },
              required: ['source'],
            },
          },
        },
        required: ['name'],
      },
      annotations: { readOnlyHint: false },
      execute: async (args) => {
        const job = store.createJob(args || {});
        return ok({ created: true, job_id: job.id, name: job.name, steps: job.steps.length });
      },
    },
    {
      name: 'add-step',
      description: 'Append one more step (one more surface to read) to an existing job.',
      inputSchema: {
        type: 'object',
        properties: {
          job: { type: 'string' },
          source: { type: 'string' },
          url: { type: 'string' },
          instruction: { type: 'string' },
        },
        required: ['job', 'source'],
      },
      annotations: { readOnlyHint: false },
      execute: async ({ job, source, url, instruction }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const step = store.addStep(found.id, { source, url, instruction });
        return ok({ added: true, job_id: found.id, step_id: step.id });
      },
    },
    {
      name: 'remember',
      description:
        'Store a standing note on a job: something that should shape every future run of it, not just this one. Appends to the job’s standing context.',
      inputSchema: {
        type: 'object',
        properties: { job: { type: 'string' }, note: { type: 'string' } },
        required: ['job', 'note'],
      },
      annotations: { readOnlyHint: false },
      execute: async ({ job, note }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const context = [found.context, note].filter(Boolean).join('\n');
        store.updateJob(found.id, { context });
        return ok({ remembered: true, job_id: found.id, standing_context: context });
      },
    },
  ];

  // Wrap every execute so the dashboard can show the agent's activity live.
  return defs.map((def) => ({
    ...def,
    execute: async (args = {}, options = {}) => {
      onToolCall({ name: def.name, args });
      return def.execute(args, options);
    },
  }));
}
