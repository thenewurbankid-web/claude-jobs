const $ = (id) => document.getElementById(id);

chrome.storage.local.get('cockpitUrl').then(({ cockpitUrl }) => {
  $('url').value = cockpitUrl || 'https://thenewurbankid-web.github.io/claude-jobs/';
});

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({ cockpitUrl: $('url').value.trim() });
  $('saved').textContent = 'Saved.';
});

chrome.alarms.getAll().then(async (alarms) => {
  const { 'claude-jobs/v3': state } = await chrome.storage.local.get('claude-jobs/v3');
  const jobs = (state && state.jobs) || [];
  const ul = $('alarms');
  const mine = alarms.filter((a) => a.name.startsWith('job:'));
  if (!mine.length) return;
  ul.replaceChildren(...mine.map((a) => {
    const job = jobs.find((j) => j.id === a.name.slice(4));
    const li = document.createElement('li');
    li.textContent = `${job ? job.name : a.name} — next ${new Date(a.scheduledTime).toLocaleString()}`;
    return li;
  }));
});
