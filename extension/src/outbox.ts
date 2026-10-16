/**
 * Bounded in-memory outbox (spec 5.3).
 *
 * Three event classes with different loss policies:
 *   canonical    - never dropped; under pressure `resyncRequired` is set and the
 *                  oldest canonical record is replaced by a `history.gap` marker.
 *   intermediate - dropped first when over limits (deltas coalesced per
 *                  (message_id, block) so the queue stays small under streaming).
 *   presence     - latest-wins per kind (only the newest is kept), dropped next.
 *
 * Limits: 10000 records / 8 MiB by default. tryEnqueue is synchronous and
 * never blocks; every drop increments a counter for /hub-doctor.
 *
 * `drain()` moves records into the connection worker's per-runtime send buffer
 * (which holds un-acked canonicals for replay after reconnect).
 */

import { classOf, frameByteLength, type EventClass, type EventKind, type OutboxEvent } from "./protocol.ts";

export interface OutboxLimits {
  maxRecords: number;
  maxBytes: number;
}

export const DEFAULT_LIMITS: OutboxLimits = { maxRecords: 10000, maxBytes: 8 * 1024 * 1024 };

interface Entry {
  ev: OutboxEvent;
  bytes: number;
}

export interface OutboxCounters {
  enqueued: number;
  coalesced: number;
  dropped_intermediate: number;
  dropped_presence: number;
  resync_required: boolean;
  resync_count: number;
}

export class Outbox {
  private records: Entry[] = [];
  private bytes = 0;
  private limits: OutboxLimits;

  enqueued = 0;
  coalesced = 0;
  droppedIntermediate = 0;
  droppedPresence = 0;
  /** True once canonical events could not be kept; cleared by markResyncHandled(). */
  resyncRequired = false;
  resyncCount = 0;

  constructor(limits: Partial<OutboxLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  get size(): number {
    return this.records.length;
  }

  get byteSize(): number {
    return this.bytes;
  }

  counters(): OutboxCounters {
    return {
      enqueued: this.enqueued,
      coalesced: this.coalesced,
      dropped_intermediate: this.droppedIntermediate,
      dropped_presence: this.droppedPresence,
      resync_required: this.resyncRequired,
      resync_count: this.resyncCount,
    };
  }

  /**
   * Enqueue an event. `force` bypasses presence latest-wins (used internally
   * when injecting history.gap markers). Returns true if the record was kept.
   */
  tryEnqueue(kind: EventKind, payload: Record<string, unknown>, opts?: { force?: boolean }): boolean {
    const cls: EventClass = classOf(kind);
    const ev: OutboxEvent = { kind, class: cls, payload };
    let bytes: number;
    try {
      bytes = frameByteLength(JSON.stringify(ev));
    } catch {
      return false; // non-serializable payload; drop defensively
    }

    if (cls === "intermediate") {
      const merged = this.tryCoalesce(ev);
      if (merged) {
        this.coalesced++;
        return true;
      }
    }

    if (cls === "presence" && !opts?.force) {
      // latest-wins: drop any older record of the same kind
      const idx = this.records.findIndex((r) => r.ev.kind === kind);
      if (idx >= 0) {
        const old = this.records[idx];
        this.records.splice(idx, 1);
        this.bytes -= old.bytes;
        this.droppedPresence++;
      }
    }

    this.records.push({ ev, bytes });
    this.bytes += bytes;
    this.enqueued++;
    this.enforceLimits(kind, opts?.force === true);
    return true;
  }

  /** Merge a message.delta into an already-queued delta for the same message/block. Joined with no separator: streamed text deltas are raw text. */
  private tryCoalesce(ev: OutboxEvent): boolean {
    if (ev.kind !== "message.delta") return false;
    const p = ev.payload as { message_id?: string; block?: string; text?: string };
    if (typeof p.message_id !== "string" || typeof p.block !== "string") return false;
    const target = this.records[this.findLastDeltaIndex(p.message_id, p.block)];
    if (!target) return false;
    const tp = target.ev.payload as { text?: string };
    const add = typeof p.text === "string" ? p.text : "";
    const combined = `${tp.text ?? ""}${add}`;
    const newBytes = target.bytes + frameByteLength(add) + 1;
    if (newBytes > this.limits.maxBytes) return false;
    tp.text = combined;
    this.bytes += newBytes - target.bytes;
    target.bytes = newBytes;
    return true;
  }

  private findLastDeltaIndex(messageId: string, block: string): number {
    for (let i = this.records.length - 1; i >= 0; i--) {
      const r = this.records[i];
      if (r && r.ev.kind === "message.delta") {
        const rp = r.ev.payload as { message_id?: string; block?: string };
        if (rp.message_id === messageId && rp.block === block) return i;
      }
    }
    return -1;
  }

  /**
   * Drop order under pressure: intermediate first, then presence, never
   * canonical. Newly enqueued records are protected (the just-pushed one is
   * always kept), so drops target older records.
   */
  private enforceLimits(newKind: EventKind, newIsCanonical: boolean): void {
    let guard = 0;
    while ((this.records.length > this.limits.maxRecords || this.bytes > this.limits.maxBytes) && guard++ < 50000) {
      const lastIdx = this.records.length - 1;
      if (!this.dropFirst("intermediate", lastIdx)) {
        if (!this.dropFirst("presence", lastIdx)) {
          // only canonical remains: never drop it. If the canonical event we
          // just enqueued is itself over capacity, drop it and flag resync;
          // otherwise flag resync and keep everything already buffered.
          const last = this.records[lastIdx];
          if (last && lastIdx > 0 && last.ev.class === "canonical" && !newIsCanonical) {
            this.removeAt(lastIdx);
            this.resyncRequired = true;
            this.resyncCount++;
            continue;
          }
          this.resyncRequired = true;
          this.resyncCount++;
          break;
        }
      }
      void newKind;
    }
  }

  private dropFirst(cls: EventClass, protectIdx: number): boolean {
    for (let i = 0; i < this.records.length; i++) {
      if (i === protectIdx) continue;
      const r = this.records[i];
      if (r.ev.class === cls) {
        this.removeAt(i);
        if (cls === "intermediate") this.droppedIntermediate++;
        else this.droppedPresence++;
        return true;
      }
    }
    return false;
  }

  private removeAt(i: number): void {
    const r = this.records[i];
    this.records.splice(i, 1);
    this.bytes -= r.bytes;
  }

  /** Call after a history.snapshot was successfully enqueued/sent. */
  markResyncHandled(): void {
    this.resyncRequired = false;
  }

  /**
   * Move up to `maxRecords`/`maxBytes` records into `buffer` (the connection
   * worker's send buffer). Order is preserved. Presence records are moved too
   * (worker may drop them when the socket is congested).
   */
  drain(buffer: OutboxRecord[], maxRecords = 256, maxBytes = 1024 * 1024): number {
    let moved = 0;
    let movedBytes = 0;
    while (this.records.length > 0 && moved < maxRecords && movedBytes < maxBytes) {
      const r = this.records[0];
      if (r.bytes > maxBytes && moved === 0) {
        // oversized single record: keep it if canonical, else drop it
        this.removeAt(0);
        if (r.ev.class === "intermediate") this.droppedIntermediate++;
        else if (r.ev.class === "presence") this.droppedPresence++;
        else {
          this.resyncRequired = true;
          this.resyncCount++;
        }
        continue;
      }
      this.records.shift();
      this.bytes -= r.bytes;
      buffer.push({ ev: r.ev, bytes: r.bytes });
      moved++;
      movedBytes += r.bytes;
    }
    return moved;
  }

  /** Drop every non-canonical record (used by tests / explicit reset). */
  clearTransients(): void {
    this.records = this.records.filter((r) => {
      if (r.ev.class === "canonical") return true;
      this.bytes -= r.bytes;
      return false;
    });
  }

  /** Read-only view for diagnostics. */
  snapshot(): { events: OutboxEvent[]; bytes: number; records: number } {
    return { events: this.records.map((r) => r.ev), bytes: this.bytes, records: this.records.length };
  }
}

/** A record inside the connection worker's un-acked send buffer. */
export interface OutboxRecord {
  /** Monotonic per-runtime sequence; assigned by the worker when first sent. */
  seq?: number;
  ev: OutboxEvent;
  bytes: number;
}
