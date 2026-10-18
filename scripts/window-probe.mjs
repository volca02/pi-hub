// window-probe.mjs — login headless and dump the /events window the browser
// would receive for a session (kind histogram). usage:
//   node scripts/window-probe.mjs [session-id]
import { mkdtempSync } from 'node:fs';
import { spawn } from 'node:child_process';

const HUB = process.env.HUB || 'http://127.0.0.1:18080';
const SESSION = process.argv[2] || 'ss_5915a9f6dde18e336398bffb';
const PORT = 9446;

const chrome = spawn('chromium', ['--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run', '--noerrdialogs', `--user-data-dir=${mkdtempSync('/tmp/pihub-win-prof')}`, 'about:blank'], { stdio: 'ignore' });
process.on('exit', () => { try { chrome.kill('SIGKILL'); } catch { /* gone */ } });
for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }

const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params, sessionId })); });
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } };
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const s = (m, p) => send(m, p, sessionId);
await s('Page.enable'); await s('Runtime.enable');
const evalj = async (expr) => {
  const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await s('Page.navigate', { url: HUB + '/login' });
await sleep(1200);
await evalj(`(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const u = document.querySelector('input[type=text], input');
  const p = document.querySelector('input[type=password]');
  if (!u || !p) return 'no-login-form';
  const set = (el, v) => { const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; d.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  set(u, ${JSON.stringify(process.env.HUB_USER || 'admin')});
  set(p, ${JSON.stringify(process.env.HUB_PASS || 'Sm0k3-Passw0rd!')});
  for (let i = 0; i < 40; i++) { const b = [...document.querySelectorAll('button')].find(x => /sign in|log ?in/i.test(x.textContent)); if (b) { b.click(); break; } await sleep(100); }
  for (let i = 0; i < 60; i++) { if (!location.pathname.startsWith('/login')) return 'logged-in'; await sleep(100); }
  return 'login-timeout';
})()`);
await sleep(800);

const dump = await evalj(`(async () => {
  const r = await fetch('/api/v1/sessions/${SESSION}/events?limit=200', { credentials: 'same-origin' });
  if (!r.ok) return JSON.stringify({ status: r.status });
  const d = await r.json();
  const kinds = {};
  for (const e of d.events) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  return JSON.stringify({ status: r.status, kinds, total: d.events.length, has_more: d.has_more,
    first: d.events[0] && { id: d.events[0].id, kind: d.events[0].kind }, last: d.events.at(-1) && { id: d.events.at(-1).id, kind: d.events.at(-1).kind } });
})()`);
console.log('WINDOW:', dump);
await send('Target.closeTarget', { targetId });
ws.close();
