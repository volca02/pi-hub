/**
 * Chain index (docs/sync-diff-design.md): pi's session branch as a git-style
 * commit chain for reconciliation against the hub.
 *
 * Pure functions over plain SessionEntryT arrays - never a ctx object, never
 * async, never a loop without a bound. The chain maps only entries that ARE
 * transcript content (user/assistant/toolResult messages + compaction
 * markers); mapped entries parent to the nearest MAPPED ancestor, so
 * bookkeeping entries (model_change, labels, ...) cannot fork the chain.
 *
 * Negotiation follows git fetch semantics:
 *   - tip + count are the ref advertisement (hello.frame chain field).
 *   - on mismatch the client answers chain.check with rangeAfter(server_tip)
 *     when it recognizes the tip; otherwise it walks parents tip-first
 *     (haveWalk) and lets the server name the deepest shared entry.
 */

import type { SessionEntryT, AgentMessageT } from "./pi-shim.js";
import { capArgsJson, roleOf, textOf, thinkingOf, truncate } from "./events.ts";

const MAX_TEXT = 8 * 1024; // match the live message.end cap: same view either way
const MAX_OUTPUT = 16 * 1024; // match the live tool.end cap
const MAX_SUMMARY = 8 * 1024;

export type ChainWireKind = "message.end" | "tool.end" | "session.compact";

export interface ChainEntryOut {
  entry_id: string;
  parent_id: string | null;
  kind: ChainWireKind;
  payload: Record<string, unknown>;
}

export interface ChainStats {
  tip: string | null;
  count: number;
}

function tsMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Date.parse(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Map one session entry to a chain entry, or null if it is not content.
 * `toolArgs` carries each tool call's arguments (id -> JSON), collected from
 * the assistant message that made the call; pi stores them on the assistant
 * entry, not the toolResult entry, but the web tool renderers need them on
 * tool.end to show a human title (`$ cargo test`) instead of a bare name.
 */
export function mapEntry(e: SessionEntryT, toolArgs?: Map<string, string>): ChainEntryOut | null {
  try {
    if (e.type === "compaction") {
      const ce = e as { summary?: string; timestamp?: string };
      return {
        entry_id: e.id,
        parent_id: null, // fixed up by the index; callers never read this field here
        kind: "session.compact",
        payload: {
          reason: "compaction",
          text: truncate(String(ce.summary ?? ""), MAX_SUMMARY),
          ts_ms: tsMs(ce.timestamp),
        },
      };
    }
    if (e.type !== "message") return null;
    const msg = (e as { message?: AgentMessageT }).message;
    if (!msg) return null;
    const role = roleOf(msg);
    const m = msg as { timestamp?: number | string; model?: string };
    if (role === "user" || role === "assistant") {
      const payload: Record<string, unknown> = {
        role,
        text: truncate(textOf((msg as { content?: unknown }).content), MAX_TEXT),
        ts_ms: tsMs(m.timestamp) ?? tsMs((e as { timestamp?: string }).timestamp),
      };
      const th = thinkingOf((msg as { content?: unknown }).content);
      if (th) payload.thinking = truncate(th, MAX_TEXT);
      if (typeof m.model === "string") payload.model = m.model;
      return { entry_id: e.id, parent_id: null, kind: "message.end", payload };
    }
    if (role === "toolResult") {
      const tr = msg as unknown as {
        toolCallId?: string;
        toolName?: string;
        content?: unknown;
        isError?: boolean;
      };
      const tcId = String(tr.toolCallId ?? "");
      const payload: Record<string, unknown> = {
        tool_call_id: tcId,
        name: String(tr.toolName ?? "tool"),
        is_error: Boolean(tr.isError),
        output: truncate(textOf(tr.content), MAX_OUTPUT),
        ts_ms: tsMs(m.timestamp),
      };
      const args = tcId ? toolArgs?.get(tcId) : undefined;
      if (typeof args === "string" && args) payload.args = capArgsJson(args, MAX_TEXT);
      // durable Agent cards keep the child join key (SubagentPeek after reload)
      const det = (tr as { details?: { agentId?: unknown } }).details;
      if (tr.toolName === "Agent" && typeof det?.agentId === "string" && det.agentId) {
        payload.agent_id = det.agentId;
      }
      return { entry_id: e.id, parent_id: null, kind: "tool.end", payload };
    }
    return null;
  } catch {
    return null; // a malformed entry must not break the walk
  }
}

export class ChainIndex {
  /** mapped chain, root -> tip order */
  readonly order: ChainEntryOut[];
  private readonly pos = new Map<string, number>();

  private constructor(order: ChainEntryOut[]) {
    this.order = order;
    order.forEach((e, i) => this.pos.set(e.entry_id, i));
  }

  static fromBranch(entries: SessionEntryT[] | null | undefined): ChainIndex {
    const byId = new Map<string, SessionEntryT>();
    for (const e of entries ?? []) {
      try {
        if (typeof e?.id === "string") byId.set(e.id, e);
      } catch {
        /* defensive */
      }
    }
    const mapped = new Map<string, ChainEntryOut>();
    const nearestMapped = (e: SessionEntryT): string | null => {
      let pid: string | null | undefined = e.parentId as string | null;
      const seen = new Set<string>();
      while (pid && !seen.has(pid)) {
        seen.add(pid);
        const hit = mapped.get(pid);
        if (hit) return hit.entry_id;
        const p = byId.get(pid);
        if (!p) return null;
        pid = p.parentId as string | null;
      }
      return null;
    };
    const order: ChainEntryOut[] = [];
    // tool-call arguments live on the assistant entry; renderers want them on tool.end
    const toolArgs = new Map<string, string>();
    for (const e of entries ?? []) {
      const msg = (e as { message?: unknown }).message as { content?: unknown } | undefined;
      if (!msg || roleOf(msg as never) !== "assistant") continue;
      for (const b of (msg.content as { type?: string; id?: string; arguments?: unknown }[]) ?? []) {
        if (b?.type === "toolCall" && typeof b.id === "string") {
          try {
            toolArgs.set(b.id, JSON.stringify(b.arguments ?? {}));
          } catch {
            /* circular args: skip */
          }
        }
      }
    }
    for (const e of entries ?? []) {
      const ce = mapEntry(e, toolArgs);
      if (!ce) continue;
      ce.parent_id = nearestMapped(e);
      mapped.set(ce.entry_id, ce);
      order.push(ce);
    }
    return new ChainIndex(order);
  }

  get tip(): string | null {
    const last = this.order[this.order.length - 1];
    return last ? last.entry_id : null;
  }

  get count(): number {
    return this.order.length;
  }

  has(id: string): boolean {
    return this.pos.has(id);
  }

  /**
   * Entries strictly after `base` (git: (base, tip]). base=null means "the
   * server holds nothing" -> the whole branch. Returns null when `base` is
   * unknown to this chain (the caller must renegotiate via haveWalk).
   */
  rangeAfter(base: string | null): ChainEntryOut[] | null {
    if (base === null) return this.order.slice();
    const idx = this.pos.get(base);
    if (idx === undefined) return null;
    return this.order.slice(idx + 1);
  }

  /** Chain ids from the tip backwards, at most `limit` (git "have" list). */
  haveWalk(limit = 64): string[] {
    const ids: string[] = [];
    for (let i = this.order.length - 1; i >= 0 && ids.length < limit; i--) {
      ids.push(this.order[i].entry_id);
    }
    return ids;
  }

  /**
   * Chunk the range so each frame serializes within `budgetBytes` (JSON of
   * the entries array, envelope excluded - the caller keeps headroom).
   * A single entry larger than the budget goes out as its own chunk: the
   * server frame cap is the hard stop, and an entry the client mapped can
   * never be silently skipped (it would fork the chain forever).
   */
  static chunk(entries: ChainEntryOut[], budgetBytes: number, maxEntries = 64): ChainEntryOut[][] {
    const chunks: ChainEntryOut[][] = [];
    let cur: ChainEntryOut[] = [];
    let curBytes = 2;
    for (const e of entries) {
      let bytes = 512;
      try {
        bytes = new TextEncoder().encode(JSON.stringify(e)).length + 1;
      } catch {
        /* non-serializable: send alone, server-side cap will reject if fatal */
      }
      if (cur.length > 0 && (curBytes + bytes > budgetBytes || cur.length >= maxEntries)) {
        chunks.push(cur);
        cur = [];
        curBytes = 2;
      }
      cur.push(e);
      curBytes += bytes;
    }
    if (cur.length > 0) chunks.push(cur);
    return chunks;
  }
}
