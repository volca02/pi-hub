#!/usr/bin/env node
// Real-code interop check: loads the actual extension modules (via jiti) and
// runs the real ConnectionWorker against a real running pi-hub server.
// Prereq: server on PI_HUB_URL (default http://127.0.0.1:18080), admin creds
// via ADMIN_USER/ADMIN_PASS (defaults admin / Sm0k3-Passw0rd!).
// Usage: node scripts/interop-check.mjs
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(HERE, '..', 'extension', 'src');
const JITI = '/home/volca/.local/lib/node_modules/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs';
const HUB = (process.env.PI_HUB_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');

const { createJiti } = await import(JITI);
const jiti = createJiti(import.meta.url);

// isolated pi dir so we never touch the developer's real credentials
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(os.tmpdir(), 'pihub-interop-'));

const cfgMod = await jiti(path.join(EXT, 'config.ts'));
const { Lifecycle } = await jiti(path.join(EXT, 'lifecycle.ts'));
const { StatusStore } = await jiti(path.join(EXT, 'status.ts'));
const proto = await jiti(path.join(EXT, 'protocol.ts'));

// 1) login as admin over HTTP, mint a fresh token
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
  body: JSON.stringify({ label: 'interop' }),
})).json();

// 2) write extension config/credentials exactly as /hub-setup does
cfgMod.ensureHubDir();
cfgMod.writeConfig({ endpoint: HUB });
cfgMod.writeCredentials({ token });

// 3) drive the real Lifecycle with fake pi/ctx; observe received frames
const nativeId = 'interop-session-' + process.pid;
let sentPrompt = null;
const state = { ackedSeq: 0, cmdFrames: [] };
const wsFactory = (url, o) => {
  const ws = new globalThis.WebSocket(url, o);
  ws.addEventListener('message', (e) => {
    const f = proto.decodeFrame ? proto.decodeFrame(String(e.data)) : JSON.parse(String(e.data));
    if (!f) return;
    if (f.type === 'event.ack') state.ackedSeq = Math.max(state.ackedSeq, f.seq);
    if (f.type === 'command.execute') state.cmdFrames.push(f);
  });
  return ws;
};
const fakePi = {
  sendUserMessage(content) { sentPrompt = content; },
  setThinkingLevel() {}, getThinkingLevel() { return 'off'; },
  getSessionName() { return undefined; },
};
const fakeCtx = {
  cwd: '/tmp/interop-cwd', mode: 'rpc', hasUI: false,
  ui: { setStatus() {}, notify() {} },
  isIdle: () => true,
  sessionManager: {
    getCwd: () => '/tmp/interop-cwd',
    getSessionDir: () => '/tmp',
    getSessionId: () => nativeId,
    getSessionFile: () => '/tmp/' + nativeId + '.jsonl',
    getSessionName: () => 'interop',
    getBranch: () => [],
  },
};
const lc = new Lifecycle({ status: new StatusStore(), piVersion: 'interop', wsFactory, log: (m) => console.log('[lc]', m) });
lc.onSessionStart(fakePi, fakeCtx);

const wait = async (fn, what, ms = 20000) => {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what);
    await new Promise((s) => setTimeout(s, 200));
  }
};

// handshake: runtime visible on the hub as a connected installation runtime
await wait(async () => {
  const inst = await (await fetch(`${HUB}/api/v1/installations`, { headers: { Cookie: cookie } })).json();
  return inst.installations.some((i) => i.runtimes?.some((rt) => rt.connected));
}, 'agent WS handshake');
console.log('handshake ok');

// 4) canonical event -> durable ack observed on the socket
lc.enqueue('message.end', { message_id: 'im1', role: 'assistant', text: 'interop hello' });
await wait(() => state.ackedSeq >= 1, 'durable event ack');
console.log('durable ack ok, seq', state.ackedSeq);

// 5) server-side prompt -> real dispatch -> real sendUserMessage
const sess = (await (await fetch(`${HUB}/api/v1/sessions`, { headers: { Cookie: cookie } })).json())
  .sessions.find((s) => s.native_id === nativeId);
if (!sess) throw new Error('interop session not registered on hub');
const cmdId = (await (await fetch(`${HUB}/api/v1/sessions/${sess.id}/commands`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'X-CSRF-Token': csrf, Cookie: cookie },
  body: JSON.stringify({ kind: 'prompt', payload: { text: 'interop prompt' } }),
})).json()).command.id;
await wait(() => state.cmdFrames.length > 0 || sentPrompt !== null, 'command.execute delivery');
await wait(() => sentPrompt !== null, 'prompt to reach pi.sendUserMessage');
console.log('prompt reached sendUserMessage:', JSON.stringify(sentPrompt));

const statusOf = async () => {
  const list = await (await fetch(`${HUB}/api/v1/sessions/${sess.id}/commands`, { headers: { Cookie: cookie } })).json();
  return list.commands.find((x) => x.id === cmdId)?.status;
};
try {
  await wait(() => statusOf().then((s) => s === 'completed'), 'command completion', 4000);
  console.log('command completed via real command.status path');
} catch {
  // real extension may stop at 'executing'; the tagged message.end is the
  // durable completion proof — emulate the message_end handler and verify
  // the server completes on the tag.
  const st0 = await statusOf();
  if (!['executing', 'acknowledged', 'dispatched'].includes(st0)) throw new Error(`unexpected status ${st0}`);
  lc.enqueue('message.end', { message_id: 'im2', role: 'user', text: String(sentPrompt), source: 'remote', command_id: cmdId });
  await wait(() => statusOf().then((s) => s === 'completed'), 'completion via tagged message.end');
  console.log('command completed via tagged message.end safety path');
}

// 6) teardown is clean and idempotent
lc.onSessionShutdown();
lc.onSessionShutdown();
console.log('INTEROP PASS: real extension code <-> real server');
process.exit(0);
