// tools.js — everything Claude in Chrome can do here, defined once,
// independent of how it is published (WebMCP surface or window bridge).
//
// The shape of the deal: Claude writes code and handles exceptions; the
// saved code does the routine work. So the authoring tools (save-extractor,
// save-job-code, test-code) matter as much as the running ones.

const ok = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

const str = { type: 'string' };
const obj = (properties, required) => ({ type: 'object', properties, ...(required ? { required } : {}) });

export function buildTools(store, deps = {}) {
  const { runJob, assembleRun, runSandboxed, extStatus, listOpenTabs, runJobInExtension, syncSchedules, onToolCall = () => {} } = deps;

  const jobDigest = (j) => ({
    id: j.id,
    name: j.name,
    goal: j.goal,
    steps: j.steps.length,
    resolves_to: store.resolveJob(j.id).plan.length,
    has: {
      view_model: Boolean(j.code && j.code.viewModel),
      api: Boolean(j.code && j.code.api),
      view: Boolean(j.code && j.code.view),
    },
    schedule: j.schedule && j.schedule.enabled ? { ...j.schedule, next: nextText(store.nextDue(j)) } : null,
    last_run: (store.latestRun(j.id) || {}).startedAt || null,
  });

  const nextText = (d) => (d ? d.toISOString() : null);

  const defs = [
    /* ---------------- orientation ---------------- */
    {
      name: 'runner-status',
      description:
        'What this dashboard can do right now: whether the extension runner is installed (which is what lets jobs run on a schedule, read your open tabs, and run saved extractor scripts with no agent involved), and which jobs are ready to run unattended.',
      inputSchema: obj({}),
      execute: async () => {
        const ext = extStatus();
        const jobs = store.listJobs().map((j) => {
          const plan = store.resolveJob(j.id).plan;
          const withCode = plan.filter((p) => p.extractor).length;
          return { job: j.name, steps: plan.length, steps_with_extractor: withCode, unattended: ext.installed && withCode === plan.length && plan.length > 0 };
        });
        return ok({
          extension_installed: ext.installed,
          extension_version: ext.version,
          can_run_unattended: ext.installed,
          can_read_open_tabs: ext.installed,
          note: ext.installed
            ? 'Saved extractors run in their tabs without you. Steps with no extractor still need Claude.'
            : 'No extension: nothing runs by itself. Steps come back for you to do by reading each page, and you can push tab urls in with import-open-tabs.',
          jobs,
        });
      },
    },

    /* ---------------- tab groups ---------------- */
    {
      name: 'list-tab-groups',
      description: 'Every saved tab group and the tabs in it, with whether each tab has an extractor script saved. Tab groups are the menu a job builds its steps from.',
      inputSchema: obj({}),
      execute: async () =>
        ok({
          groups: store.listGroups().map((g) => ({
            id: g.id,
            name: g.name,
            tabs: g.tabs.map((t) => ({ id: t.id, label: t.label, url: t.url, note: t.note, has_extractor: Boolean(t.extractor && t.extractor.code), extractor_last_ok: t.extractor ? t.extractor.lastOk : null })),
          })),
        }),
    },
    {
      name: 'create-tab-group',
      description: 'Make a new tab group, optionally with tabs in it.',
      inputSchema: obj({ name: str, tabs: { type: 'array', items: obj({ label: str, url: str, note: str }, ['url']) } }, ['name']),
      execute: async ({ name, tabs }) => {
        const g = store.createGroup(name);
        if (tabs && tabs.length) store.addTabs(g.id, tabs);
        return ok({ created: true, group_id: g.id, name: g.name, tabs: store.getGroup(g.id).tabs.length });
      },
    },
    {
      name: 'add-tab',
      description: 'Add one tab to a group. Once it is in a group it shows up as an option when adding a step to any job.',
      inputSchema: obj({ group: str, url: str, label: str, note: { ...str, description: 'What to look for on this page.' } }, ['group', 'url']),
      execute: async ({ group, url, label, note }) => {
        const g = store.findGroup(group);
        if (!g) return fail(`No tab group matching "${group}". Call list-tab-groups, or create-tab-group first.`);
        const tab = store.addTab(g.id, { label: label || url, url, note });
        return ok({ added: true, group: g.name, tab_id: tab.id });
      },
    },
    {
      name: 'import-open-tabs',
      description:
        'Put browser tabs into a group. This page cannot read your tabs — it has no such API — so either the extension supplies them, or you pass the ones you can see yourself. Urls already in the group are skipped.',
      inputSchema: obj({
        group: { ...str, description: 'Group to add them to. Created if it does not exist.' },
        tabs: { type: 'array', description: 'Omit to let the extension read them, if installed.', items: obj({ url: str, label: str }, ['url']) },
      }, ['group']),
      execute: async ({ group, tabs }) => {
        const g = store.findGroup(group) || store.createGroup(group);
        let incoming = tabs;
        if (!incoming || !incoming.length) {
          if (!extStatus().installed) return fail('No tabs given and the extension is not installed, so nothing can read them. Pass the tabs you can see, as [{url, label}].');
          const open = await listOpenTabs();
          incoming = open.map((t) => ({ url: t.url, label: t.title }));
        }
        const { added, skipped } = store.addTabs(g.id, incoming);
        return ok({ group: g.name, group_id: g.id, added: added.map((t) => ({ id: t.id, label: t.label, url: t.url })), skipped });
      },
    },

    /* ---------------- jobs and composition ---------------- */
    {
      name: 'list-jobs',
      description: 'Every saved job: how many steps it has, what it resolves to once groups and included jobs are expanded, which code it already has, and its schedule.',
      inputSchema: obj({}),
      execute: async () => ok({ jobs: store.listJobs().map(jobDigest) }),
    },
    {
      name: 'get-job',
      description:
        'One job in full: goal, standing context, the resolved plan (every group and included job expanded into concrete tabs, in order, each saying where it came from and whether it has an extractor), any composition problems, the code saved on it, and recent runs.',
      inputSchema: obj({ job: str, memory_depth: { type: 'integer' } }, ['job']),
      execute: async ({ job, memory_depth }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}". Call list-jobs.`);
        const { plan, contexts, problems } = store.resolveJob(found.id);
        return ok({
          id: found.id,
          name: found.name,
          goal: found.goal,
          standing_context: contexts,
          composition: found.steps.map((s) => ({
            step_id: s.id, kind: s.kind, enabled: s.enabled !== false,
            target: s.kind === 'group' ? (store.getGroup(s.groupId) || {}).name
              : s.kind === 'job' ? (store.getJob(s.jobId) || {}).name
              : s.kind === 'tab' ? (store.getTab(s.groupId, s.tabId) || {}).label
              : s.label,
          })),
          resolved_plan: plan.map((p) => ({ order: p.order, ref: p.ref, label: p.label, url: p.url, instruction: p.instruction, via: p.via, has_extractor: Boolean(p.extractor) })),
          problems,
          code: { view_model: Boolean(found.code && found.code.viewModel), api: Boolean(found.code && found.code.api), view: Boolean(found.code && found.code.view) },
          schedule: found.schedule,
          recent_runs: store.runsFor(found.id).slice(0, memory_depth || 3).map((r) => ({
            run_id: r.id, started: r.startedAt, ran_by: r.ranBy, summary: r.summary,
            data: r.data, findings: r.entries.map((e) => ({ source: e.source, text: e.text, by_extractor: e.viaExtractor })),
          })),
        });
      },
    },
    {
      name: 'create-job',
      description: 'Save a new job. Steps can each be a tab, a whole tab group, another job, or a one-off url — so jobs compose.',
      inputSchema: obj({
        name: str, goal: str, context: str,
        steps: {
          type: 'array',
          description: 'Each step gives exactly one of: tab, group, include (another job name), or url.',
          items: obj({ tab: str, group: str, include: str, url: str, label: str, instruction: str }),
        },
      }, ['name']),
      execute: async (args) => {
        const job = store.createJob(args || {});
        const { plan, problems } = store.resolveJob(job.id);
        return ok({ created: true, job_id: job.id, steps: job.steps.length, resolves_to: plan.length, problems });
      },
    },
    {
      name: 'add-step',
      description: 'Append a step to a job. Give exactly one of tab, group, include or url. Including another job is how an over-arching job reuses a smaller one.',
      inputSchema: obj({ job: str, tab: str, group: str, include: str, url: str, label: str, instruction: str }, ['job']),
      execute: async ({ job, ...spec }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const step = store.addStep(found.id, spec);
        if (!step) return fail('Could not match that step. Give one of: tab, group, include (a job name), or url.');
        const { plan, problems } = store.resolveJob(found.id);
        return ok({ added: true, step_id: step.id, kind: step.kind, resolves_to: plan.length, problems });
      },
    },
    {
      name: 'remove-step',
      description: 'Remove one step from a job.',
      inputSchema: obj({ job: str, step_id: str }, ['job', 'step_id']),
      execute: async ({ job, step_id }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        store.removeStep(found.id, step_id);
        return ok({ removed: true, steps: store.getJob(found.id).steps.length });
      },
    },
    {
      name: 'remember',
      description: 'Add a standing note to a job: something that should shape every future run, not just this one.',
      inputSchema: obj({ job: str, note: str }, ['job', 'note']),
      execute: async ({ job, note }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const context = [found.context, note].filter(Boolean).join('\n');
        store.updateJob(found.id, { context });
        return ok({ remembered: true, standing_context: context });
      },
    },

    /* ---------------- code you write ---------------- */
    {
      name: 'save-extractor',
      description:
        'Save a script against a tab, so future runs read that page without you. The code is a function body run IN that page: it gets the real DOM and must `return` JSON-able data. Write it once from what you see on the page, then the extension runs it on every scheduled run. Keep it defensive — pages change.',
      inputSchema: obj({
        tab: { ...str, description: 'Tab id, label or url.' },
        code: { ...str, description: 'Function body. e.g. return [...document.querySelectorAll("[role=listitem]")].slice(0,20).map(n => ({ title: n.innerText.trim() }))' },
        note: { ...str, description: 'What it returns, for the next person.' },
      }, ['tab', 'code']),
      execute: async ({ tab, code, note }) => {
        const hit = store.findTab(tab);
        if (!hit) return fail(`No tab matching "${tab}". Call list-tab-groups.`);
        store.setExtractor(hit.group.id, hit.tab.id, { code, note: note || '' });
        return ok({ saved: true, tab: hit.tab.label, group: hit.group.name, runs_without_claude: extStatus().installed });
      },
    },
    {
      name: 'get-extractor',
      description: 'Read back the script saved against a tab, with when it last ran and whether it worked.',
      inputSchema: obj({ tab: str }, ['tab']),
      execute: async ({ tab }) => {
        const hit = store.findTab(tab);
        if (!hit) return fail(`No tab matching "${tab}".`);
        return ok({ tab: hit.tab.label, url: hit.tab.url, extractor: hit.tab.extractor || null });
      },
    },
    {
      name: 'save-job-code',
      description:
        'Save one of a job’s three code parts. view_model: a JSON Schema describing what one run of this job produces. api: a function body (input) => data that turns the collected step data into that shape — input is { steps, contexts, job }. view: a function body (data) => html string that renders it. The dashboard runs api and view in a sandboxed frame.',
      inputSchema: obj({
        job: str,
        part: { type: 'string', enum: ['view_model', 'api', 'view'] },
        code: str,
      }, ['job', 'part', 'code']),
      execute: async ({ job, part, code }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const key = part === 'view_model' ? 'viewModel' : part;
        store.setJobCode(found.id, key, code);
        return ok({ saved: true, job: found.name, part, next: part === 'api' ? 'Call test-code to run it against the last run before trusting it.' : undefined });
      },
    },
    {
      name: 'get-job-code',
      description: 'Read back a job’s saved view model, api and view.',
      inputSchema: obj({ job: str }, ['job']),
      execute: async ({ job }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        return ok({ job: found.name, code: store.getJobCode(found.id) });
      },
    },
    {
      name: 'test-code',
      description:
        'Run a job’s api (or a snippet you pass) against the data from its last run, in the sandbox, and return the result or the error. Use this to iterate on code without waiting for a real run.',
      inputSchema: obj({ job: str, code: { ...str, description: 'Optional: test this instead of the saved api.' } }, ['job']),
      execute: async ({ job, code }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const last = store.runsFor(found.id).find((r) => r.entries.length);
        if (!last) return fail('No run with collected data yet. Run the job once first.');
        const input = {
          steps: last.entries.map((e) => ({ ref: e.ref, label: e.source, data: e.data })),
          contexts: store.resolveJob(found.id).contexts,
          job: { name: found.name, goal: found.goal },
        };
        const res = await runSandboxed(code || store.getJobCode(found.id).api, input);
        return res.ok ? ok({ ran: true, result: res.value, logs: res.logs }) : fail(`Code failed: ${res.error}`);
      },
    },

    /* ---------------- running ---------------- */
    {
      name: 'run-job-now',
      description:
        'Run a job immediately. With the extension installed, every step that has an extractor runs in its own tab and comes back as structured data, with no page reading. Steps without one are returned as needs_agent for you to do. Then the job’s api assembles the view model.',
      inputSchema: obj({ job: str, in_extension: { type: 'boolean', description: 'Run entirely in the extension worker, even with no dashboard tab focused.' } }, ['job']),
      execute: async ({ job, in_extension }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        if (in_extension && extStatus().installed) {
          const res = await runJobInExtension(found.id);
          return res.ok ? ok(res.result) : fail(res.error);
        }
        const res = await runJob(store, found.id, { via: 'claude' });
        if (!res.ok) return fail(res.error);
        return ok({
          run_id: res.runId,
          collected: res.collected.map((c) => ({ label: c.label, data: c.data })),
          needs_agent: res.needsAgent,
          data: res.data,
          problems: res.problems,
          next: res.needsAgent.length
            ? 'Open each needs_agent url, read it, and call record-step-result. Then finish-job. Consider save-extractor for each one so next time is automatic.'
            : 'Every step ran from saved code. Call finish-job with a digest when you have written one.',
        });
      },
    },
    {
      name: 'start-job',
      description: 'Open a run without executing anything, when you want to work the steps yourself. Returns the resolved plan plus what past runs found.',
      inputSchema: obj({ job: str }, ['job']),
      execute: async ({ job }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const existing = store.openRun(found.id);
        const run = existing || store.startRun(found.id);
        const { plan, contexts } = store.resolveJob(found.id);
        return ok({
          run_id: run.id, resumed: Boolean(existing),
          standing_context: contexts,
          steps: plan.map((p) => ({ order: p.order, ref: p.ref, label: p.label, url: p.url, instruction: p.instruction, has_extractor: Boolean(p.extractor) })),
          previous: store.runsFor(found.id).slice(1, 3).map((r) => ({ started: r.startedAt, summary: r.summary })),
        });
      },
    },
    {
      name: 'record-step-result',
      description: 'Write what you found at one step into the run. Pass structured data too where you can — that is what a view renders and what the next run compares against.',
      inputSchema: obj({ run_id: str, ref: str, source: str, finding: str, data: { type: 'object' } }, ['run_id', 'finding']),
      execute: async ({ run_id, ref, source, finding, data }) => {
        const entry = store.recordEntry(run_id, { ref: ref || null, source: source || '', text: finding, data: data || null });
        if (!entry) return fail(`No run with id "${run_id}".`);
        return ok({ recorded: true, entry_id: entry.id });
      },
    },
    {
      name: 'finish-job',
      description: 'Close a run and store the digest. The digest is what the next run reads to report only what changed.',
      inputSchema: obj({ run_id: str, summary: str, data: { type: 'object' } }, ['run_id', 'summary']),
      execute: async ({ run_id, summary, data }) => {
        const run = store.finishRun(run_id, summary, data);
        if (!run) return fail(`No run with id "${run_id}".`);
        // If the job has an api and the caller passed no data, build the view
        // model from what this run actually collected.
        let assembled = data;
        if (assembled === undefined && assembleRun) {
          assembled = await assembleRun(store, run.jobId, run_id);
          if (assembled) store.finishRun(run_id, summary, assembled);
        }
        return ok({ finished: true, entries: run.entries.length, data: assembled });
      },
    },
    {
      name: 'search-memory',
      description: 'Search findings, digests and structured data across every past run of every job.',
      inputSchema: obj({ query: str, job: str, limit: { type: 'integer' } }),
      execute: async ({ query = '', job, limit }) => {
        const scope = job ? store.findJob(job) : null;
        if (job && !scope) return fail(`No job matching "${job}".`);
        return ok({ query, hits: store.searchMemory(query, { jobId: scope ? scope.id : null, limit: limit || 20 }) });
      },
    },

    /* ---------------- scheduling ---------------- */
    {
      name: 'set-schedule',
      description:
        'Put a job on a schedule. With the extension installed this becomes a real alarm that fires with no tab open. Without it, the dashboard can only notice while it is open.',
      inputSchema: obj({
        job: str,
        every: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'interval'] },
        at: { ...str, description: 'HH:MM, for daily/weekdays/weekly.' },
        days: { type: 'array', items: { type: 'integer' }, description: '0=Sunday .. 6=Saturday, for weekly.' },
        minutes: { type: 'integer', description: 'For interval. Minimum 5.' },
        enabled: { type: 'boolean' },
      }, ['job', 'every']),
      execute: async ({ job, ...spec }) => {
        const found = store.findJob(job);
        if (!found) return fail(`No job matching "${job}".`);
        const schedule = store.setSchedule(found.id, spec);
        if (syncSchedules) await syncSchedules(store.listJobs());
        return ok({
          scheduled: true, job: found.name, schedule,
          next: nextText(store.nextDue(store.getJob(found.id))),
          unattended: extStatus().installed,
          note: extStatus().installed ? 'The extension will run this on time.' : 'No extension installed, so this only fires while a dashboard tab is open.',
        });
      },
    },
    {
      name: 'list-due-jobs',
      description: 'Jobs with a schedule, in the order they next come due, and when each last ran. Ask for this when you want to know what is waiting.',
      inputSchema: obj({}),
      execute: async () =>
        ok({
          now: new Date().toISOString(),
          due: store.dueJobs().map(({ job, next }) => ({
            job: job.name, job_id: job.id, next: nextText(next),
            last_fired: job.schedule.lastFiredAt, every: job.schedule.every, at: job.schedule.at,
          })),
        }),
    },
  ];

  return defs.map((def) => ({
    ...def,
    execute: async (args = {}, options = {}) => {
      onToolCall({ name: def.name, args });
      return def.execute(args, options);
    },
  }));
}
