#!/usr/bin/env node
// Strict self-healing sync check (real extension code <-> real server):
//  1. pi opens an existing session with content -> server must request a
//     snapshot at hello (per-session empty rule) and the full transcript must
//     become visible over REST (flat wire payload - the nested-only server
//     read once "applied" an empty snapshot and erased transcripts).
//  2. pi restarts (new runtime): the old runtime's outbox is gone, only a
//     full snapshot can heal -> foreign-runtime rule.
// Prereq: server on PI_HUB_URL, admin creds ADMIN_USER/ADMIN_PASS.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(HERE, '..', 'extension', 'src');
const JITI = '/home/volca/.local/lib/node_modules/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs';
const HUB = (process.env.PI_HUB_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');

const { createJiti } = await import(JITI);
const jiti = createJiti(import.meta.url);
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(os.tmpdir(), 'pihub-selfheal-'));

const cfgMod = await jiti(path.join(EXT, 'config.ts'));
const { Lifecycle } = await jiti(path.join(EXT, 'lifecycle.ts'));
const { StatusStore } = await jiti(path.join(EXT, 'status.ts'));

const r = await fetch(`${HUB}/api/v1/login`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ identifier: process.env.ADMIN_USER || 'admin', password: process.env.ADMIN_PASS || 'Sm0k3-Passw0rd!' }),
});
if (!r.ok) { console.error('login failed', r.status); process.exit(1); }
const jar = {};
for (const c of r.headers.getSetCookie?.() || []) {
  const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
}
const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
const csrf = jar['hub_csrf'];
const { token } = await (await fetch(`${HUB}/api/v1/tokens`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
  body: JSON.stringify({ label: 'selfheal' }),
})).json();

cfgMod.ensureHubDir();
cfgMod.writeConfig({ endpoint: HUB, allow_insecure: true });
cfgMod.writeCredentials({ token });

const branch = (texts) => texts.map((t, i) => ({
  type: 'message',
  id: 'entry' + i,
  parentId: i ? 'entry' + (i - 1) : null,
  timestamp: new Date(1700000000000 + i).toISOString(),
  message: { role: i % 2 ? 'assistant' : 'user', timestamp: 1700000000000 + i, content: [{ type: 'text', text: t }] },
}));

const fakePi = { sendUserMessage() {}, setThinkingLevel() {}, getThinkingLevel() { return 'off'; } };

function makeLifecycle(nativeId, texts) {
  const ctx = {
    cwd: '/tmp/selfheal-cwd', mode: 'rpc', hasUI: false,
    ui: { setStatus() {}, notify() {} },
    isIdle: () => true,
    sessionManager: {
      getCwd: () => '/tmp/selfheal-cwd',
      getSessionDir: () => '/tmp',
      getSessionId: () => nativeId,
      getSessionFile: () => '/tmp/' + nativeId + '.jsonl',
      getSessionName: () => 'selfheal',
      getBranch: () => branch(texts),
    },
  };
  const lc = new Lifecycle({ status: new StatusStore(), piVersion: 'selfheal', log: () => {} });
  lc.onSessionStart(fakePi, ctx);
  return lc;
}

const wait = async (fn, what, ms = 25000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what);
    await new Promise((s) => setTimeout(s, 250));
  }
};

async function transcript(sid) {
  const j = await (await fetch(`${HUB}/api/v1/sessions/${sid}/events`, { headers: { Cookie: cookie } })).json();
  return (j.events || [])
    .filter((e) => e.class === 'canonical' && e.kind.startsWith('message.'))
    .map((e) => e.payload.text);
}

const nativeId = 'selfheal-' + Date.now();
let lc = makeLifecycle(nativeId, ['one', 'two', 'three']);
const sess = await wait(async () => {
  const j = await (await fetch(`${HUB}/api/v1/sessions`, { headers: { Cookie: cookie } })).json();
  return (j.sessions || []).find((s) => s.native_id === nativeId) || undefined;
}, 'session registration');
console.log('session registered');

await wait(async () => (await transcript(sess.id)).join('|') === 'one|two|three', 'cold snapshot full transcript');
console.log('PASS 1: existing session synced via chain push at hello (ref negotiation)');

// pi restarts: new runtime, extended branch. The old runtime's un-acked tail
// can never be replayed; only the foreign-runtime snapshot rule heals it.
lc.onSessionShutdown();
lc = makeLifecycle(nativeId, ['one', 'two', 'three', 'after-restart']);
await wait(async () => (await transcript(sess.id)).join('|') === 'one|two|three|after-restart', 'foreign-runtime full resync');
console.log('PASS 2: restart healed transcript via fast-forward chain push');

lc.onSessionShutdown();
console.log('SELFHEAL PASS');
process.exit(0);
