// mobile-shot.mjs — screenshot pi-hub web at phone width via headless chromium CDP.
// usage: node scripts/mobile-shot.mjs [path] [out.png] [width] [height]
// Spawns its own headless chromium and SIGKILLs it on exit — a killed node
// process must never orphan the browser (an orphan once burned 2 cores for
// hours after a probe timed out).
import { mkdtempSync } from 'node:fs';
import { spawn } from 'node:child_process';

const PORT = 9445;
const CHROME = process.env.CHROME || 'chromium';
let chrome = null;
try {
  await fetch(`http://127.0.0.1:${PORT}/json/version`); // already up: reuse
} catch {
  chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run', '--noerrdialogs',
    `--user-data-dir=${mkdtempSync('/tmp/pihub-shot-prof')}`, 'about:blank',
  ], { stdio: 'ignore' });
  process.on('exit', () => {
    try {
      chrome?.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  });
  for (let i = 0; i < 80; i++) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/json/version`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

const HUB = process.env.HUB || 'http://127.0.0.1:18080';
const path = process.argv[2] || '/';
const out = process.argv[3] || '/tmp/mobile.png';
const W = +(process.argv[4] || 390), H = +(process.argv[5] || 844);

const ver = await (await fetch('http://127.0.0.1:9445/json/version')).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const send = (method, params = {}, sessionId) =>
  new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    ws.send(JSON.stringify({ id: mid, method, params, sessionId }));
  });
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
  }
};
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const s = (m, p) => send(m, p, sessionId);

await s('Page.enable');
await s('Runtime.enable');
await s('Network.enable');
await s('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });
await s('Emulation.setUserAgentOverride', {
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
});

const evalj = async (expr) => {
  const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
  return r.result.value;
};

await s('Page.navigate', { url: HUB + '/login' });
await new Promise((r) => setTimeout(r, 900));
if (process.env.LOGOUT_FIRST) { await evalj(`fetch('/api/v1/logout',{method:'POST'}).catch(()=>{})`).catch(()=>{}); await new Promise(r=>setTimeout(r,400)); await s('Page.navigate',{url:HUB+'/login'}); await new Promise(r=>setTimeout(r,700)); }
if (process.env.SKIP_AUTH) {
  const shot0 = await s('Page.captureScreenshot', { format: 'png' });
  (await import('node:fs')).writeFileSync(out, Buffer.from(shot0.data, 'base64'));
  console.log('wrote (no auth)', out);
  process.exit(0);
}
// log in through the real form
await evalj(`(async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const u = document.querySelector('input[type=text], input[name*=user i], input');
  const p = document.querySelector('input[type=password]');
  if (!u || !p) return 'no-login-form';
  const set = (el, v) => { const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; d.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  set(u, ${JSON.stringify(process.env.HUB_USER || 'admin')});
  set(p, ${JSON.stringify(process.env.HUB_PASS || 'Sm0k3-Passw0rd!')});
  for (let i = 0; i < 40; i++) {
    const b = [...document.querySelectorAll('button')].find(x => /sign in|log ?in/i.test(x.textContent));
    if (b) { b.click(); break; }
    await sleep(100);
  }
  for (let i = 0; i < 60; i++) { if (!location.pathname.startsWith('/login')) return 'logged-in'; await sleep(100); }
  return 'login-timeout';
})()`)
  .then((r) => console.log('auth:', r));

if (path !== '/' && path !== '/login') {
  await s('Page.navigate', { url: HUB + path });
} else {
  await s('Page.navigate', { url: HUB + '/' });
}
await new Promise((r) => setTimeout(r, 1500));
if (process.env.CLICK) {
  console.log(
    'click:',
    await evalj(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      for (let i = 0; i < 30; i++) {
        const want = ${JSON.stringify(process.env.CLICK)};
        const b = [...document.querySelectorAll('button, summary, [role="button"]')].find(
          (x) =>
            x.textContent.includes(want) ||
            (x.getAttribute('title') || '').includes(want) ||
            (x.getAttribute('aria-label') || '').includes(want),
        );
        if (b) { b.click(); await sleep(120); const t = b.getAttribute('title'); await sleep(480); return 'clicked title=' + t; }
        await sleep(100);
      }
      return 'button-not-found';
    })()`),
  );
}
if (process.env.TYPE) {
  console.log(
    'type:',
    await evalj(`(async () => {
      let ta = null;
      for (let i = 0; i < 30; i++) { ta = document.querySelector('textarea'); if (ta) break; await new Promise(r => setTimeout(r, 100)); }
      if (!ta) return 'no-textarea';
      ta.focus();
      const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, ${JSON.stringify(process.env.TYPE)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 500));
      return 'typed';
    })()`),
  );
}
console.log('url now:', await evalj('location.href'));
console.log('scroll/inner:', await evalj('JSON.stringify({sw: document.documentElement.scrollWidth, iw: window.innerWidth, sh: document.documentElement.scrollHeight, ih: window.innerHeight})'));
const shot = await s('Page.captureScreenshot', { format: 'png' });
const fs = await import('node:fs');
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('wrote', out);
process.exit(0);
