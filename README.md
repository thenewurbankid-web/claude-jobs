# Claude Jobs

A job board for a browser AI agent, plus a Chrome extension that runs those
jobs on a schedule without one.

**Dashboard:** https://thenewurbankid-web.github.io/claude-jobs/

## The idea

A **job** is an over-arching task. Its steps are composed, not fixed — each
step is one of:

| Step kind | What it is |
| --- | --- |
| tab | one tab from a tab group |
| group | a whole tab group, expanded in order |
| job | another job, included whole |
| url | a one-off address |

So "Monday review" can include "Morning catch-up" rather than repeating its
four steps. Cycles are detected and reported, never followed.

**Tab groups** are the menu steps are built from. Add a tab to a group and it
appears as an option on every job — nothing is hardcoded.

## Who does what

The browser forces this split, and it is the whole design:

- **Claude in Chrome** writes the code and handles exceptions. It can read
  your open tabs and push them in (`import-open-tabs`); a web page cannot —
  `chrome.tabs` does not exist in page context, in any browser.
- **The extension** runs the code: saved extractors in real tabs,
  `chrome.alarms` for schedules that fire with no tab open, notifications.
- **The dashboard** stores everything and renders it. It runs the job's `api`
  and `view` in a sandboxed frame, never on its own origin.

Nothing can start Claude in Chrome from a page or an extension — no such API
exists. **Claude always has to be started by you.** The point of the
extension is that the routine run no longer needs it.

## Code on a job

Claude writes four kinds of code; all of it is stored here and editable:

- **extractor** (per tab) — a function body that runs *in that page* and
  returns JSON. Written once, then every run reads that page deterministically.
- **view model** (per job) — JSON Schema of what one run produces.
- **api** (per job) — `(input) => data`, where input is `{ steps, contexts, job }`.
- **view** (per job) — `(data) => html`.

`test-code` runs the api against the last real run so Claude can iterate
without waiting for a new one.

## Tools offered to the agent

`runner-status` · `list-tab-groups` · `create-tab-group` · `add-tab` ·
`import-open-tabs` · `list-jobs` · `get-job` · `create-job` · `add-step` ·
`remove-step` · `remember` · `save-extractor` · `get-extractor` ·
`save-job-code` · `get-job-code` · `test-code` · `run-job-now` · `start-job` ·
`record-step-result` · `finish-job` · `search-memory` · `set-schedule` ·
`list-due-jobs`

Published as WebMCP tools where the browser has it (current draft:
`window.toolManager.registerTool`, falling back to `navigator.modelContext`),
and always callable as `window.claudeJobs.call(name, args)`.

## Installing the extension

1. `chrome://extensions` → Developer mode → **Load unpacked** → pick
   `extension/`.
2. Open the dashboard. The header pill should read `runner <version>`.
3. Options → set the dashboard address if you host it elsewhere.

The manifest asks for `<all_urls>`, because running your extractor in an
arbitrary tab means read/write access to that page. If you would rather not
grant that, replace `host_permissions` with the specific origins you use —
the runner only ever touches tabs a job names.

`js/resolve.js` is the single definition of what a job composes to; the
extension gets a generated copy via `scripts/sync-shared.sh`. Run it after
changing that file.

## Running the dashboard locally

```bash
python3 -m http.server 8080
```

WebMCP needs a secure context, so use `localhost` or https.

## Scheduling, honestly

- **With the extension**: `chrome.alarms` fires on time with no tab open, as
  long as Chrome is running. Steps with extractors run and you get a
  notification; steps without come back needing Claude.
- **Without it**: a schedule is only noticed while a dashboard tab is open.
- **Neither case wakes Claude.** A run that needs Claude waits for you.

## Limits worth knowing

- Memory is per browser profile (`localStorage`, or extension storage when
  installed). **Export** moves it.
- Opening many tabs from the page needs pop-ups allowed; the extension does
  not have that problem, and closes only the tabs it opened.
- The seeded Work group points at generic Outlook/Teams/Jira/GitHub URLs.
  Point them at your own.
