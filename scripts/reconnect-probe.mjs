#!/usr/bin/env node
// Reconnect storm probe: real Lifecycle/ConnectionWorker, real server, PURE IDLE.
// Counts socket opens/closes with codes and prints lastError. If this storms,
// the bug is in the worker itself; if quiet, the trigger is pi-side interaction.
// Usage: PI_HUB_URL=http://127.0.0.1:18080 node scripts/reconnect-probe.mjs [seconds]
import { mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(HERE, '..', 'extension', 'src');
const JITI = '/home/volca/.local/lib/node_modules/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti.cjs';
const HUB = (process.env.PI_HUB_URL || 'http://127.0.0.1:18080').replace(/\/$/, '');
const SECS = Number(process.argv[2] || 45);

// --- instrument WebSocket BEFORE the extension loads it ---
const RealWS = globalThis.WebSocket;
let opens = 0;
const closes = [];
const events = [];
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1) + "s";
class WatchedWS extends RealWS {
  constructor(url, opts) {
    super(url, opts);
    opens++;
    const id = opens;
    events.push(`${stamp()} ws#${id} created`);
    this.addEventListener("open", () => events.push(`${stamp()} ws#${id} open`));
    this.addEventListener("close", (ev) => {
      closes.push({ id, code: ev.code, reason: ev.reason || "" });
      events.push(`${stamp()} ws#${id} CLOSE code=${ev.code} reason=${ev.reason || "-"}`);
    });
    const origSend = this.send.bind(this);
    this.send = (data) => {
      try {
        const t = JSON.parse(String(data)).type;
        if (t !== "event") events.push(`${stamp()} ws#${id} send ${t}`);
      } catch { /* binary or malformed */ }
      return origSend(data);
    };
    const origAdd = this.addEventListener.bind(this);
    this.addEventListener("message", (ev) => {
      try {
        const f = JSON.parse(String(ev.data));
        if (f.type === "pong" || f.type === "heartbeat.ok") return;
        events.push(`${stamp()} ws#${id} recv ${f.type}${f.kind ? "/" + f.kind : ""}${f.needs_snapshot ? " needs_snapshot" : ""}`);
      } catch { /* ignore */ }
    });
  }
}
globalThis.WebSocket = WatchedWS;

const { createJiti } = await import(JITI);
const jiti = createJiti(import.meta.url);
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(os.tmpdir(), 'pihub-probe-'));

const cfgMod = await jiti(path.join(EXT, 'config.ts'));
const { Lifecycle } = await jiti(path.join(EXT, 'lifecycle.ts'));
const { StatusStore } = await jiti(path.join(EXT, 'status.ts'));

let token = process.env.PI_HUB_TOKEN;
if (!token) {
  const JAR = path.join(mkdtempSync(path.join(os.tmpdir(), 'pihub-probe-jar-')), 'cookies');
  execFileSync('curl', ['-s', '-c', JAR, '-X', 'POST', `${HUB}/api/v1/login`, '-H', 'content-type: application/json',
    '-d', JSON.stringify({ identifier: process.env.ADMIN_USER || 'admin', password: process.env.ADMIN_PASS || 'Sm0k3-Passw0rd!' })], { encoding: 'utf8' });
  const csrf = execFileSync('grep', ['hub_csrf', JAR], { encoding: 'utf8' }).trim().split(/\s+/).pop();
  const tokResp = JSON.parse(
    execFileSync('curl', ['-s', '-b', JAR, '-X', 'POST', `${HUB}/api/v1/tokens`,
      '-H', `X-CSRF-Token: ${csrf}`, '-H', 'content-type: application/json',
      '-d', JSON.stringify({ label: 'probe' })], { encoding: 'utf8' }) || '{}',
  );
  token = tokResp.token;
}
if (!token) { console.error('no token (PI_HUB_TOKEN or admin login)'); process.exit(1); }

cfgMod.ensureHubDir();
cfgMod.writeConfig({ endpoint: HUB, allow_insecure: true });
cfgMod.writeCredentials({ token });

const fakePi = { sendUserMessage() {}, setThinkingLevel() {}, getThinkingLevel() { return 'off'; } };
const ctx = {
  cwd: '/tmp/probe-cwd', mode: 'rpc', hasUI: false,
  ui: { setStatus() {}, notify() {} },
  isIdle: () => true,
  sessionManager: {
    getCwd: () => '/tmp/probe-cwd',
    getSessionDir: () => '/tmp',
    getSessionId: () => 'probe-' + Date.now(),
    getSessionFile: () => '/tmp/probe.jsonl',
    getSessionName: () => 'probe',
    getBranch: () => [{ type: 'message', message: { role: 'user', timestamp: 1700000000000, content: [{ type: 'text', text: 'seed' }] } }],
  },
};
const lc = new Lifecycle({ status: new StatusStore(), piVersion: 'probe', log: () => {} });
lc.onSessionStart(fakePi, ctx);

// --- activity: realistic streaming turn with big payloads ---
let mid = 0;
const msgId = () => `m-${Date.now()}-${mid++}`;
const turn = async (label, bigTextLen) => {
  const id = msgId();
  events.push(`${stamp()} -- turn ${label} start mid=${id}`);
  lc.setBusy(true);
  lc.enqueue("message.start", { message_id: id, role: "assistant" });
  for (let i = 0; i < 120; i++) {
    lc.enqueue("message.delta", { message_id: id, text: `chunk${i} ` + "x".repeat(80) });
    if (i % 20 === 0) await new Promise((s) => setTimeout(s, 20));
  }
  lc.enqueue("message.end", { message_id: id, role: "assistant", text: "x".repeat(1000) });
  const tc = "tc-" + id;
  lc.enqueue("tool.start", { tool_call_id: tc, name: "bash", args: JSON.stringify({ command: "big thing" }) });
  lc.enqueue("tool.update", { tool_call_id: tc, update: "y".repeat(3000) });
  lc.enqueue("tool.end", { tool_call_id: tc, output: "z".repeat(bigTextLen), is_error: false });
  lc.enqueue("message.end", { message_id: msgId(), role: "assistant", text: `done ${label}` });
  lc.setBusy(false);
};
await turn("small", 500);
await new Promise((s) => setTimeout(s, 1200));
await turn("medium", 20000);
await new Promise((s) => setTimeout(s, 1200));
await turn("big", 60000);
await new Promise((s) => setTimeout(s, 1200));
await turn("oversize", 90000);
await new Promise((s) => setTimeout(s, 3000));
events.push(`${stamp()} -- turns done, going idle`);
await new Promise((s) => setTimeout(s, SECS * 1000));
lc.onSessionShutdown();

for (const e of events) console.log(e);
console.log(`\nopens=${opens} closes=${closes.length}`);
const codes = {};
for (const c of closes) codes[c.code + ":" + c.reason] = (codes[c.code + ":" + c.reason] || 0) + 1;
console.log("close codes:", JSON.stringify(codes));
console.log(closes.length > opens ? "STORM: more closes than opens in idle window" : closes.length === 1 ? "quiet (single close at shutdown)" : "unexpected extra closes");
process.exit(0);
