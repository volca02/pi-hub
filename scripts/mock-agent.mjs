#!/usr/bin/env node
// Mock Pi agent for testing a bare pi-hub server without a real Pi process.
// Usage:
//   PI_HUB_URL=http://127.0.0.1:8080 node scripts/mock-agent.mjs <token>
// Optional env: SESSION_ID (default mock-session-1), CWD, ONCE=1 to exit after first prompt completes.
import { setTimeout as sleep } from 'node:timers/promises';

const HUB = (process.env.PI_HUB_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const TOKEN = process.argv[2];
if (!TOKEN) { console.error('usage: mock-agent.mjs <installation-token>'); process.exit(1); }
const WS_URL = HUB.replace(/^http/, 'ws') + '/api/v1/agent/ws';
const rt = 'rt_' + Array.from({ length: 24 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
let seq = 0;
const session = {
  native_id: process.env.SESSION_ID || 'mock-session-1',
  name: 'Mock session',
  cwd: process.env.CWD || process.cwd(),
  model: 'mock/model',
  thinking_level: 'off',
};

const log = (...a) => console.log('[mock]', ...a);
let ws;
let connected = false;

function send(obj) { ws.send(JSON.stringify({ v: 1, ...obj })); }

async function event(kind, klass, payload) {
  seq += 1;
  send({
    type: 'event', runtime_id: rt, seq, session,
    event: { kind, class: klass, ...payload },
  });
  log('event', kind, 'seq', seq);
}

async function run() {
  ws = new WebSocket(WS_URL, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const pending = new Map(); // command_id -> {status}

  ws.onopen = () => {
    connected = true;
    log('open; hello as', rt);
    send({
      type: 'hello', runtime_id: rt, machine_name: 'mockbox',
      extension_version: '0.0.0-mock', pi_version: 'mock',
      capabilities: ['prompt', 'interrupt', 'compact', 'set_thinking'],
      last_seq: seq, active_session: session,
    });
  };
  ws.onclose = (e) => { connected = false; log('closed', e.code, e.reason || ''); };
  ws.onerror = () => { /* onclose follows */ };

  ws.onmessage = async (msg) => {
    const f = JSON.parse(msg.data);
    switch (f.type) {
      case 'hello.ok': {
        log('hello.ok epoch', f.epoch, 'last_seq', f.last_seq, 'needs_snapshot', f.needs_snapshot);
        if (f.needs_snapshot) {
          await event('history.snapshot', 'canonical', {
            messages: [
              { role: 'user', text: 'hello (mock history)' },
              { role: 'assistant', text: 'hi, this is replayed mock history' },
            ],
          });
        }
        setInterval(() => send({
          type: 'heartbeat', runtime_id: rt, ts: Math.floor(Date.now() / 1000),
          busy: false, outbox_events: 0, outbox_bytes: 0, dropped_intermediate: 0,
        }), f.heartbeat_interval_ms || 15000).unref?.();
        break;
      }
      case 'event.ack': log('ack up to seq', f.seq); break;
      case 'heartbeat.ok': break;
      case 'snapshot.request':
        log('snapshot requested:', f.reason);
        await event('history.snapshot', 'canonical', {
          messages: [{ role: 'user', text: 'hello (mock history)' }],
        });
        break;
      case 'command.execute': {
        const { command_id, command, payload, target } = f;
        log('command.execute', command_id, command, JSON.stringify(payload).slice(0, 80));
        if (target.native_session_id !== session.native_id) {
          send({ type: 'command.status', runtime_id: rt, command_id, status: 'failed', error: 'wrong session' });
          break;
        }
        send({ type: 'command.status', runtime_id: rt, command_id, status: 'acknowledged', error: null });
        await sleep(200);
        send({ type: 'command.status', runtime_id: rt, command_id, status: 'executing', error: null });
        if (command === 'prompt') {
          await event('agent.state', 'presence', { busy: true });
          // fidelity: pi's queue mirror stamps a digest while the turn runs,
          // so busy window fetches carry the queue replay row (bug81 shape)
          await event('agent.queue', 'canonical', { api: 1, digest: `mock-${command_id.slice(-4)}`, steering: ['queued while busy'], follow_up: [] });
          await event('message.start', 'intermediate', { message_id: `m${seq}`, role: 'user' });
          await event('message.end', 'canonical', {
            message_id: `m${seq}`, role: 'user', text: payload.text,
            source: 'remote', command_id,
          });
          await sleep(300);
          const aid = `m${seq + 1}`;
          await event('message.start', 'intermediate', { message_id: aid, role: 'assistant' });
          for (const piece of ['Thinking… ', 'mock reply ', 'to: ', payload.text]) {
            await sleep(120);
            await event('message.delta', 'intermediate', { message_id: aid, block: 'text', text: piece });
          }
          await event('message.end', 'canonical', {
            message_id: aid, role: 'assistant', text: `Thinking… mock reply to: ${payload.text}`,
            thinking: 'mock thinking', usage: { input: 10, output: 7, cost: 0 },
          });
          await event('agent.state', 'presence', { busy: false });
        } else if (command === 'interrupt') {
          log('mock interrupt: nothing running');
        } else {
          log('mock noop for', command);
        }
        await sleep(200);
        send({ type: 'command.status', runtime_id: rt, command_id, status: 'completed', error: null });
        if (process.env.ONCE === '1') { log('ONCE: exiting'); process.exit(0); }
        break;
      }
      default:
        log('frame', f.type);
    }
  };

  // keepalive loop for status visibility
  for (;;) {
    await sleep(5000);
    if (!connected) { log('reconnecting in 2s'); await sleep(2000); return run(); }
  }
}

run().catch((e) => { console.error(e); process.exit(1); });
