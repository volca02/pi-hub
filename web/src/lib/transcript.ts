import type {
  AgentStatePayload,
  EventRow,
  HistoryGapPayload,
  HistorySnapshotPayload,
  MessageDeltaPayload,
  MessageEndPayload,
  MessageStartPayload,
  ToolEndPayload,
  ToolStartPayload,
  ToolUpdatePayload,
} from "../types";

export type Block = { type: "text"; text: string } | { type: "thinking"; text: string };

export interface TranscriptItem {
  key: string;
  seq: number;
  ts: string;
  /** message.start/delta/end (end may arrive alone, e.g. from history.snapshot) */
  kind: "message" | "tool" | "agent.state" | "session.meta" | "history.gap" | "session.compact" | "session.compacting" | "agent.queue" | "user.queued" | "agent.commands" | "error";
  /* message */
  messageId?: string;
  role?: string;
  blocks?: Block[];
  finalized?: boolean;
  usage?: { input?: number; output?: number; cost?: number };
  source?: string | null;
  commandId?: string | null;
  model?: string | null;
  /* tool */
  toolCallId?: string;
  name?: string;
  args?: string;
  updates?: string[];
  output?: string;
  isError?: boolean;
  toolDone?: boolean;
  /** Agent tool: pi-subagents id linking this card to a child hub session */
  agentId?: string;
  /* gap / status */
  gap?: { from: number; to: number };
  busy?: boolean;
  payload?: Record<string, unknown>;
  events: EventRow[];
}

export interface Transcript {
  items: TranscriptItem[];
  busy: boolean | null;
  gap: boolean;
}

/** same normalization the echo dedup uses: collapse whitespace, 120-char prefix */
export function normText(t: string): string {
  return t.replace(/\s+/g, " ").trim().slice(0, 120);
}

const asObj = (p: unknown): Record<string, unknown> =>
  p && typeof p === "object" ? (p as Record<string, unknown>) : {};

function newItem(ev: EventRow, kind: TranscriptItem["kind"]): TranscriptItem {
  return { key: `e${ev.id}`, seq: ev.sequence, ts: ev.created_at, kind, events: [ev] };
}

function pushBlock(item: TranscriptItem, block: string, text: string): void {
  const blocks = (item.blocks ??= []);
  const want: Block["type"] = block === "thinking" ? "thinking" : "text";
  // Append only to the TAIL block of the wanted type: appending to the last
  // same-type block anywhere would re-order text that streamed before an
  // interleaved thinking block back in front of it.
  const last = blocks[blocks.length - 1];
  if (last && last.type === want) {
    last.text += text;
    return;
  }
  blocks.push({ type: want, text });
}

function msgEnd(ev: EventRow): TranscriptItem {
  const p = asObj(ev.payload) as unknown as MessageEndPayload;
  const item: TranscriptItem = {
    ...newItem(ev, "message"),
    messageId: p.message_id,
    role: p.role ?? "assistant",
    finalized: true,
    blocks: [],
    usage: p.usage,
    source: p.source ?? null,
    commandId: p.command_id ?? null,
    model: p.model ?? null,
  };
  if (p.thinking) item.blocks!.push({ type: "thinking", text: p.thinking });
  if (p.text) item.blocks!.push({ type: "text", text: p.text });
  return item;
}

function toolEnd(ev: EventRow): TranscriptItem {
  const p = asObj(ev.payload) as unknown as ToolEndPayload;
  return {
    ...newItem(ev, "tool"),
    toolCallId: p.tool_call_id,
    name: p.name ?? "tool",
    // chain entries carry args on tool.end (pi stores them on the assistant
    // entry; ChainIndex copies them over); live flows get them from tool.start
    args: typeof p.args === "string" ? p.args : "",
    output: p.output ?? "",
    isError: !!p.is_error,
    toolDone: true,
    updates: [],
    // Agent cards keep the child join key (pi-subagents stamps agent_id)
    ...(typeof p.agent_id === "string" && p.agent_id ? { agentId: p.agent_id } : {}),
  };
}

function findMessage(items: TranscriptItem[], id: string | undefined): TranscriptItem | undefined {
  if (!id) return undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "message" && it.messageId === id) return it;
  }
  return undefined;
}

function findTool(items: TranscriptItem[], id: string | undefined): TranscriptItem | undefined {
  if (!id) return undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "tool" && it.toolCallId === id) return it;
  }
  return undefined;
}

/** Append one event row, returning a new transcript (immutable for React). */
export function applyEvent(t: Transcript, ev: EventRow): Transcript {
  const items = t.items.slice();
  let busy = t.busy;
  let gap = t.gap;
  const p = asObj(ev.payload);

  // Chain rows (docs/sync-diff-design.md): durable entries replace the
  // streamed scratch rows they finalized - messages AND tools.
  //
  // A settle push fans out as ONE batched frame (every row carries the same
  // `replaces` list, so rows must not be applied with independent purges -
  // a later row would delete an item an earlier row in the same batch just
  // rebuilt). Inside the batch the replaces list is stripped: message.end
  // finalizes the streamed item in place (findMessage), tool.end merges into
  // the live tool item (findTool: args/output/name all ride on the chain
  // row) - so live views keep their exact order with zero flash.
  const batch = ev.batch as EventRow[] | undefined;
  if (batch && batch.length > 0) {
    let out = items;
    for (const b of batch) {
      const plain = { ...b, payload: { ...(b.payload as object), replaces: undefined } } as EventRow;
      out = applyEvent({ items: out, busy, gap }, plain).items;
    }
    return { items: out, busy, gap };
  }
  if (p.chain === true && Array.isArray(p.replaces)) {
    // Solo chain row (legacy fanout shape): purge superseded STREAMED items,
    // but never items a chain row built - those are the replacement, not a
    // casualty, even when a later row's replaces list names their ids.
    const kill = new Set((p.replaces as unknown[]).filter((x): x is string => typeof x === "string"));
    const own = new Set([p.message_id, p.tool_call_id].filter((x): x is string => typeof x === "string"));
    const durable = (it: TranscriptItem) => (it.events[0]?.payload as Record<string, unknown> | undefined)?.chain === true;
    if (kill.size > 0) {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (durable(it)) continue;
        const hit =
          (it.messageId && kill.has(it.messageId) && it.messageId) ||
          (it.toolCallId && kill.has(it.toolCallId) && it.toolCallId);
        if (hit && !own.has(hit)) items.splice(i, 1);
      }
    }
  }
  switch (ev.kind) {
    case "message.start": {
      const mp = p as unknown as MessageStartPayload;
      if (findMessage(items, mp.message_id)) break; // duplicate start
      const it: TranscriptItem = {
        ...newItem(ev, "message"),
        messageId: mp.message_id,
        role: mp.role ?? "assistant",
        blocks: [],
        finalized: false,
      };
      items.push(it);
      break;
    }
    case "message.delta": {
      const dp = p as unknown as MessageDeltaPayload;
      let it = findMessage(items, dp.message_id);
      if (!it) {
        it = {
          ...newItem(ev, "message"),
          messageId: dp.message_id,
          role: "assistant",
          blocks: [],
          finalized: false,
        };
        items.push(it);
      } else {
        it = { ...it, events: it.events.concat(ev) };
        items[items.indexOf(findMessage(items, dp.message_id)!)] = it;
      }
      if (!it.finalized && typeof dp.text === "string") pushBlock(it, dp.block ?? "text", dp.text);
      break;
    }
    case "message.end": {
      const prev = findMessage(items, (p as unknown as MessageEndPayload).message_id);
      const it = msgEnd(ev);
      if (prev) {
        items[items.indexOf(prev)] = it;
      } else {
        items.push(it);
      }
      // (queue chips are a single agent.queue snapshot item: retired per
      // message chips are gone, so there is nothing to reconcile here)
      break;
    }
    case "tool.start": {
      const tp = p as unknown as ToolStartPayload;
      const seen = findTool(items, tp.tool_call_id);
      if (seen) {
        /* A start is not always first: pi fires tool_execution_update ahead of
         * tool_execution_start for most tools (517 of 755 tool calls on prod),
         * so the update has usually built the item already. The old "duplicate
         * start" break discarded the frame - and on the live path the start is
         * the ONLY carrier of args, so every such card read "$ ?" until the
         * chain row landed a turn later. A late start still gets to fill in
         * what the update-created item never had. (regression: bug83) */
        const adopt: Partial<TranscriptItem> = {};
        if (!seen.args && typeof tp.args === "string" && tp.args) adopt.args = tp.args;
        if ((!seen.name || seen.name === "tool") && typeof tp.name === "string" && tp.name)
          adopt.name = tp.name;
        if (Object.keys(adopt).length)
          items[items.indexOf(seen)] = { ...seen, ...adopt };
        break;
      }
      items.push({
        ...newItem(ev, "tool"),
        toolCallId: tp.tool_call_id,
        name: tp.name ?? "tool",
        args: tp.args ?? "",
        updates: [],
        toolDone: false,
      });
      break;
    }
    case "tool.update": {
      const up = p as unknown as ToolUpdatePayload;
      const prev = findTool(items, up.tool_call_id);
      if (prev) {
        items[items.indexOf(prev)] = {
          ...prev,
          events: prev.events.concat(ev).slice(-100),
          // progress is latest-wins: agent tools stream a full state blob per
          // tick; keeping every one just re-renders the same wall
          updates: [typeof up.text === "string" ? up.text : ""],
        };
      } else {
        items.push({
          ...newItem(ev, "tool"),
          toolCallId: up.tool_call_id,
          name: up.name ?? "tool",
          updates: [typeof up.text === "string" ? up.text : ""],
          toolDone: false,
        });
      }
      break;
    }
    case "tool.end": {
      const prev = findTool(items, (p as unknown as ToolEndPayload).tool_call_id);
      const it = toolEnd(ev);
      if (prev) {
        it.updates = prev.updates;
        it.args = it.args || prev.args;
        items[items.indexOf(prev)] = it;
      } else {
        items.push(it);
      }
      break;
    }
    case "agent.state": {
      const ap = p as unknown as AgentStatePayload;
      busy = !!ap.busy;
      // Presence rows are NOT conversation content: inline "agent idle" lines
      // read as a live status claim and stale ones contradict the header badge.
      // Only connection errors stay visible (real events); they clear when
      // presence reports healthy again. Live state = header badge.
      const err = typeof ap.err === "string" && ap.err ? ap.err : null;
      const last = items[items.length - 1];
      const lastState = last && last.kind === "agent.state" ? last : null;
      if (!err) {
        if (lastState) items.pop();
        break;
      }
      const it = { ...newItem(ev, "agent.state"), busy, payload: p };
      if (lastState && String(lastState.payload?.err ?? "") === err) {
        items[items.length - 1] = { ...it, events: lastState.events.concat(ev) };
      } else {
        items.push(it);
      }
      break;
    }
    case "session.meta": {
      items.push({ ...newItem(ev, "session.meta"), payload: p });
      break;
    }
    case "session.compact": {
      // a durable marker (chain or live) ends the compaction: drop the live
      // "compacting…" interleave and any streamed duplicates it replaces
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kind === "session.compacting" || (p.chain === true && items[i].kind === "session.compact")) {
          items.splice(i, 1);
        }
      }
      items.push({ ...newItem(ev, "session.compact"), payload: p });
      break;
    }
    case "agent.commands": {
      // pi's accessible command registry: latest stamp replaces the list
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kind === "agent.commands") items.splice(i, 1);
      }
      items.push({ ...newItem(ev, "agent.commands"), payload: p });
      break;
    }
    case "session.compacting": {
      // live progress: the durable session.compact replaces it when done
      items.push({ ...newItem(ev, "session.compacting"), payload: p });
      break;
    }
    case "agent.queue": {
      // pi's authoritative queue snapshot: latest stamp wins outright
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kind === "agent.queue") items.splice(i, 1);
      }
      const q = p as { steering?: unknown; follow_up?: unknown };
      const n =
        (Array.isArray(q.steering) ? q.steering.length : 0) +
        (Array.isArray(q.follow_up) ? q.follow_up.length : 0);
      if (n > 0) {
        items.push({ ...newItem(ev, "agent.queue"), payload: p });
      }
      break;
    }
    case "user.queued": {
      // Legacy shim for sessions whose extension predates agent.queue:
      // per-item rows, live-only, consumed when the eventual user echo shows
      // up (same normalized prefix). Once a session has ever stamped a real
      // agent.queue digest, that snapshot owns the UI and these are noise.
      const qp = p as { text?: unknown; mode?: unknown; api?: unknown };
      if (qp.api !== 1 || typeof qp.text !== "string") break;
      if (items.some((i) => i.kind === "agent.queue")) break;
      const label = qp.mode === "steer" ? "steering pi" : qp.mode === "followUp" ? "follow-up queued in pi" : "queued in pi";
      items.push({ ...newItem(ev, "user.queued"), payload: { text: qp.text, label } });
      break;
    }
    case "history.snapshot": {
      // A snapshot is authoritative for a COLD view (session opened, resync
      // button). Applied onto a transcript that already shows conversation it
      // must NOT erase: pi's own snapshot drops tool calls after compaction,
      // which rendered as "tools vanish when the turn settles". Show the
      // compaction divider instead and leave the rendered history intact.
      if (items.some((i) => i.kind === "message" || i.kind === "tool")) {
        items.push({ ...newItem(ev, "session.compact"), payload: { reason: "snapshot" } });
        break;
      }
      return { items: snapshotItems(ev, items), busy, gap };
    }
    case "history.gap": {
      const gp = p as unknown as HistoryGapPayload;
      // Legacy rows: compaction used to be reported as a gap with dummy
      // seq 0 -> 0. Real gaps carry an actual seq range (from < to).
      if (gp.from === 0 && gp.to === 0) {
        items.push({ ...newItem(ev, "session.compact"), payload: { reason: "manual" } });
      } else {
        gap = true;
        items.push({ ...newItem(ev, "history.gap"), gap: { from: gp.from, to: gp.to } });
      }
      break;
    }
    case "error": {
      items.push({ ...newItem(ev, "error"), payload: p });
      break;
    }
    default:
      break; // unknown kind: ignore rather than break the transcript
  }
  // A legacy queued chip is consumed the moment pi's user echo lands: match
  // on the 120-char normalized prefix (payloads may be truncated elsewhere).
  for (let i = items.length - 1; i >= 0; i--) {
    const chip = items[i];
    if (chip.kind !== "user.queued") continue;
    const want = normText(String(chip.payload?.text ?? ""));
    const consumed = items
      .slice(i + 1)
      .some(
        (later) =>
          later.kind === "message" &&
          later.role === "user" &&
          normText(transcriptText(later)) === want,
      );
    if (consumed) items.splice(i, 1);
  }
  // Pending chips always sit at the bottom of the transcript, like pi's TUI
  // queue display: their position in the event stream would otherwise strand
  // them above everything streamed after they were queued.
  let pinned = items;
  const chip = (i: TranscriptItem) => i.kind === "agent.queue" || i.kind === "user.queued";
  if (items.some(chip)) {
    pinned = items.filter((i) => !chip(i)).concat(items.filter(chip));
  }
  return { items: pinned, busy, gap };
}

function snapshotItems(ev: EventRow, keep: TranscriptItem[]): TranscriptItem[] {
  const snap = asObj(ev.payload) as unknown as HistorySnapshotPayload;
  const out: TranscriptItem[] = keep.filter(
    (i) =>
      i.kind === "history.gap" || i.kind === "session.compact" || i.kind === "agent.state" || i.kind === "session.meta",
  );
  const msgs = Array.isArray(snap.messages) ? snap.messages : [];
  let n = 0;
  for (const m of msgs) {
    const id = `e${ev.id}s${n++}`;
    const base = { key: id, seq: ev.sequence, ts: ev.created_at, events: [ev] };
    if (m.role === "tool") {
      out.push({
        ...base,
        kind: "tool",
        toolCallId: m.tool_call_id ?? id,
        name: m.name ?? "tool",
        // a snapshot without args made every cold-opened tool card anonymous
        // (bug83 again): the summary is capped with capArgsJson, so it parses
        args: m.args_summary ?? "",
        output: m.text ?? "",
        isError: !!m.is_error,
        toolDone: true,
        updates: [],
      });
    } else {
      const blocks: Block[] = [];
      if (m.thinking) blocks.push({ type: "thinking", text: m.thinking });
      if (m.text) blocks.push({ type: "text", text: m.text });
      out.push({
        ...base,
        kind: "message",
        messageId: id,
        role: m.role ?? "assistant",
        blocks,
        finalized: true,
      });
    }
  }
  return out;
}

export const emptyTranscript: Transcript = { items: [], busy: null, gap: false };

export function buildTranscript(events: EventRow[]): Transcript {
  return events.reduce(applyEvent, emptyTranscript);
}

export function transcriptText(item: TranscriptItem): string {
  return (item.blocks ?? [])
    .filter((b): b is Extract<Block, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/* A refetched window is the truth-sync point. The live array is cleared when
   a fetch starts, so whatever it holds at merge time streamed in DURING the
   fetch. A streamed row dies only when provably already represented:
   - the snapshot holds its exact id (plain duplicate delivery), or
   - its id is below the window's floor: a genuinely fresh row is inserted at
     the global max, so it can never sit under the page floor - that shape is
     content the chain reinit superseded (the bug79 doubling).
   What must NEVER drop: a raced row inside the window's id range the snapshot
   skipped. Ids are assigned at INSERT, not at commit, so two same-second
   commits can land id-first/commit-last and the snapshot misses the lower id
   - bug81 range-trimmed (id <= window max) exactly such a row, and prod lost
   one of two console steers; the synthetic i64::MAX queue-replay id armed the
   range rule. Membership and a real floor cannot be poisoned by it. */
export function liveAfter(
  live: EventRow[],
  win: { ids: ReadonlySet<number>; min: number | null },
): EventRow[] {
  return live.filter((e) => !win.ids.has(e.id) && !(win.min !== null && e.id < win.min));
}
