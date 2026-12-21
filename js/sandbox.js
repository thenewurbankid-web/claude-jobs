// sandbox.js — runs Claude-written code away from the cockpit.
//
// A job's `api` and `view` are code the agent wrote. They are useful, and they
// are also the least trusted thing in the app, so neither runs on the
// dashboard's own origin: both go into an <iframe sandbox="allow-scripts">,
// which has an opaque origin and therefore no access to our storage, cookies
// or DOM. Communication is postMessage only.

const FRAME_SRC = `<!doctype html><meta charset="utf-8"><body><script>
addEventListener('message', async (ev) => {
  const { id, code, input, mode } = ev.data || {};
  if (!id) return;
  const reply = (ok, payload) => parent.postMessage({ id, ok, ...payload }, '*');
  try {
    const fn = new Function('input', 'console', code);
    const logs = [];
    const shim = { log: (...a) => logs.push(a.map(String).join(' ')), warn: (...a) => logs.push('warn: ' + a.map(String).join(' ')), error: (...a) => logs.push('error: ' + a.map(String).join(' ')) };
    const out = await fn(input, shim);
    if (mode === 'html') {
      reply(true, { html: typeof out === 'string' ? out : String(out == null ? '' : out), logs });
    } else {
      reply(true, { value: JSON.parse(JSON.stringify(out === undefined ? null : out)), logs });
    }
  } catch (e) {
    reply(false, { error: (e && e.message) || String(e), stack: e && e.stack ? String(e.stack).split('\\n')[1] || '' : '' });
  }
});
parent.postMessage({ ready: true }, '*');
<\/script>`;

let framePromise = null;

function getFrame() {
  if (framePromise) return framePromise;
  framePromise = new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
    frame.srcdoc = FRAME_SRC;
    const onReady = (ev) => {
      if (ev.source === frame.contentWindow && ev.data && ev.data.ready) {
        removeEventListener('message', onReady);
        resolve(frame);
      }
    };
    addEventListener('message', onReady);
    frame.addEventListener('error', () => reject(new Error('sandbox failed to load')));
    document.body.appendChild(frame);
    setTimeout(() => reject(new Error('sandbox did not start')), 5000);
  });
  return framePromise;
}

let seq = 0;

/**
 * Run `code` with `input` in the sandbox.
 * @param {string} code  body of a function (input, console) => any
 * @param {any} input    structured-cloneable input
 * @param {{mode?: 'json'|'html', timeout?: number}} opts
 * @returns {Promise<{ok: boolean, value?: any, html?: string, logs?: string[], error?: string}>}
 */
export async function runSandboxed(code, input, { mode = 'json', timeout = 8000 } = {}) {
  if (!code || !String(code).trim()) return { ok: false, error: 'No code saved yet.' };
  const frame = await getFrame();
  const id = `s${(seq += 1)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      removeEventListener('message', onMsg);
      resolve({ ok: false, error: `Timed out after ${timeout}ms.` });
    }, timeout);
    const onMsg = (ev) => {
      if (!ev.data || ev.data.id !== id) return;
      clearTimeout(timer);
      removeEventListener('message', onMsg);
      resolve(ev.data);
    };
    addEventListener('message', onMsg);
    frame.contentWindow.postMessage({ id, code: String(code), input, mode }, '*');
  });
}

/** Render a job's view into a visible sandboxed frame. */
export function renderViewFrame(container, viewCode, data) {
  container.replaceChildren();
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('title', 'Job view');
  frame.style.cssText = 'width:100%;border:0;background:transparent;min-height:160px';
  const doc = `<!doctype html><meta charset="utf-8">
<style>
 body{margin:0;padding:12px;background:transparent;color:#e7e9ee;
      font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
 a{color:#6ea8fe} h1,h2,h3{font-size:14px;margin:0 0 8px}
 table{border-collapse:collapse;width:100%;font-size:12.5px}
 td,th{border-bottom:1px solid #262b33;padding:5px 7px;text-align:left}
 .err{color:#f87171;font-family:ui-monospace,Menlo,monospace;font-size:12px;white-space:pre-wrap}
</style><body><div id="root"></div><script>
const data = ${JSON.stringify(data === undefined ? null : data)};
try {
  const out = new Function('data', ${JSON.stringify(String(viewCode || ''))})(data);
  document.getElementById('root').innerHTML = typeof out === 'string' ? out : '';
} catch (e) {
  document.getElementById('root').innerHTML = '<div class="err">view failed: ' + (e && e.message) + '</div>';
}
parent.postMessage({ viewHeight: document.documentElement.scrollHeight }, '*');
<\/script>`;
  frame.srcdoc = doc;
  const onMsg = (ev) => {
    if (ev.source === frame.contentWindow && ev.data && ev.data.viewHeight) {
      frame.style.height = `${Math.min(900, Math.max(120, ev.data.viewHeight + 8))}px`;
    }
  };
  addEventListener('message', onMsg);
  container.appendChild(frame);
  return () => removeEventListener('message', onMsg);
}
