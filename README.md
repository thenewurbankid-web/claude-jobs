# Claude Jobs

A single-page job board for a browser AI agent, hosted on GitHub Pages.

You save **jobs** — over-arching tasks made of ordered **steps**, one step per
surface you want read (Mail, Teams, Jira board, GitHub, Calendar, anything with
a URL). The page then does three things:

1. **Opens the tabs.** One click opens every step's URL in order.
2. **Publishes itself to the agent as tools.** Where the browser supports
   [WebMCP](https://webmachinelearning.github.io/webmcp/), the page registers
   its jobs as callable tools, so Claude in Chrome can list your jobs, start
   one, and work through the steps itself. Where it doesn't, the same tools are
   callable from page script.
3. **Remembers.** Every run is stored — what was found at each step and the
   digest at the end — so the next run can report only what changed.

No backend, no build step, no account. State lives in `localStorage` and
travels by JSON export/import.

## The tools it offers an agent

| Tool | What it does |
| --- | --- |
| `list-jobs` | Every saved job, its sources and when it last ran |
| `get-job` | One job in full: goal, standing context, steps, recent findings |
| `start-job` | Opens a run, returns the ordered steps to work through |
| `record-step-result` | Writes what was found at one step into memory |
| `finish-job` | Closes the run and stores the digest as long-term memory |
| `search-memory` | Searches findings and digests across every past run |
| `create-job` | Saves a new job with its steps |
| `add-step` | Appends one more surface to an existing job |
| `remember` | Adds a standing note that shapes every future run |

Registration follows the current W3C Community Group draft
(`window.toolManager.registerTool(tool, { signal })`) and falls back to the
earlier `navigator.modelContext` / `document.modelContext` surfaces, then to a
plain `window.claudeJobs` bridge. The status pill in the header says which one
is live.

## Using it with Claude in Chrome

Open the dashboard in a tab and say, for example:

> Work my Morning catch-up job and write the findings back to the dashboard.

The agent calls `start-job`, opens each step's URL, records a finding per step,
then `finish-job` with the digest. If WebMCP isn't live in your Chrome, the
pill shows `page bridge` and the agent can still drive it:

```js
await window.claudeJobs.call('start-job', { job: 'Morning catch-up' });
```

## Running it locally

Any static server works; it must be `localhost` or `https`, because WebMCP is
secure-context only:

```bash
python3 -m http.server 8080
```

## Deploying to GitHub Pages

Push to `main` and set **Settings → Pages → Source: Deploy from a branch →
main / (root)**. `.nojekyll` is already present. No workflow needed.

## Notes

* Opening several tabs at once needs pop-ups allowed for the site; the page
  tells you how many Chrome blocked. Letting the agent navigate avoids this.
* Memory is per browser profile. Use **Export** to move it, or to back it up.
* The seeded job's URLs are generic (Outlook, Teams, `jira.atlassian.com`,
  GitHub notifications) — point them at your own tenant and board.
