import { useCallback, useEffect, useRef, useState } from "react";
import { api, errMsg } from "../lib/api";
import { readDraft, writeDraft } from "../lib/util";
import type { Command, SessionSummary } from "../types";
import { Badge, Button, Spinner, Textarea, cx } from "./ui";

/** per-session draft prompts, kept for the lifetime of the page */
const drafts = new Map<string, string>();

const STATUS_TONE: Record<string, "zinc" | "green" | "amber" | "red" | "indigo"> = {
  pending: "indigo",
  dispatched: "amber",
  acknowledged: "amber",
  executing: "amber",
  completed: "green",
  failed: "red",
  cancelled: "zinc",
  unknown: "red",
};

export default function Composer({
  session,
  commands,
  capabilities,
  busy,
  onSubmitted,
}: {
  session: SessionSummary;
  commands: Command[];
  /** capabilities advertised by the session installation's connected runtime */
  capabilities: string[];
  busy: boolean;
  onSubmitted: () => void;
}) {
  const [text, setText] = useState(() => readDraft(session.id));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text);
  textRef.current = text;

  /* Preserve drafts per session: in-memory Map keyed by session (survives
     unmounts while switching selection) with localStorage as a fallback. */
  const prevSession = useRef(session.id);
  useEffect(() => {
    if (prevSession.current !== session.id) {
      drafts.set(prevSession.current, textRef.current);
      writeDraft(prevSession.current, textRef.current);
      prevSession.current = session.id;
      setText(drafts.get(session.id) ?? readDraft(session.id));
      setError(null);
    }
  }, [session.id]);

  useEffect(() => {
    drafts.set(session.id, text);
    const t = window.setTimeout(() => writeDraft(session.id, text), 200);
    return () => window.clearTimeout(t);
  }, [text, session.id]);

  const canPrompt = capabilities.includes("prompt");
  const canInterrupt = capabilities.includes("interrupt");
  const isActive = session.state === "active";
  const canSendNow = canPrompt && isActive && !busy;
  const sendNowReason = !canPrompt
    ? "Runtime does not advertise the prompt capability"
    : !isActive
      ? "Session is not active — queue instead"
      : busy
        ? "Pi is busy — queue the prompt instead"
        : "Send immediately";
  const interruptReason = !canInterrupt
    ? "Runtime does not advertise the interrupt capability"
    : !isActive
      ? "Session is not active"
      : !busy
        ? "Agent is idle"
        : "Abort the current run";

  const submit = useCallback(
    async (kind: "prompt" | "interrupt", body?: string) => {
      setSending(true);
      setError(null);
      try {
        const idem = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        await api.post<{ command: Command }>(
          `/sessions/${encodeURIComponent(session.id)}/commands`,
          kind === "prompt"
            ? { kind, payload: { text: body ?? "" }, idempotency_key: idem }
            : { kind, payload: {}, idempotency_key: idem },
        );
        if (kind === "prompt") {
          setText("");
          drafts.delete(session.id);
          writeDraft(session.id, "");
        }
        onSubmitted();
      } catch (e) {
        setError(errMsg(e));
      } finally {
        setSending(false);
      }
    },
    [session.id, onSubmitted],
  );

  /* "/" focuses the composer (handled globally via this event target check) */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) return;
      if (document.querySelector("[role='dialog']")) return;
      e.preventDefault();
      areaRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* Show outstanding prompts AND any non-prompt command that has not reached
     * a quiet terminal state (interrupt/compact/set_thinking results must be
     * visible — an abort that silently vanished is the worst UX). */
  const mine = commands
    .filter((c) => c.status !== "completed" && c.status !== "cancelled")
    .slice(0, 4);

  return (
    <div className="shrink-0 border-t border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900/60">
      {error ? (
        <p role="alert" className="mb-1.5 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}

      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Textarea
            ref={areaRef}
            rows={2}
            value={text}
            placeholder={
              canPrompt
                ? "Message Pi…  Enter to queue · Shift+Enter for newline"
                : "This runtime does not accept remote prompts"
            }
            disabled={!canPrompt}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                // Enter honours Send-now semantics when allowed, otherwise queues.
                void submit("prompt", textRef.current);
              }
            }}
          />
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge tone={isActive ? "green" : session.state === "offline" ? "amber" : "zinc"}>
              {session.state}
            </Badge>
            <Badge tone={busy ? "amber" : "zinc"}>{busy ? "busy" : "idle"}</Badge>
            {mine.map((c) => (
              <Badge key={c.id} tone={STATUS_TONE[c.status] ?? "zinc"}>
                {c.kind !== "prompt" ? `${c.kind} ` : ""}
                <span className="mono">{c.id.slice(0, 8)}</span> {c.status}
                {c.status === "pending" && typeof c.position === "number" ? ` · #${c.position}` : ""}
                {c.error ? ` · ${c.error}` : ""}
              </Badge>
            ))}
          </div>
        </div>

        <div className={cx("flex flex-col gap-1.5")}>
          <Button
            variant="primary"
            disabled={sending || !text.trim() || !canSendNow}
            tooltip={sendNowReason}
            onClick={() => void submit("prompt", text)}
          >
            {sending ? <Spinner /> : null} Send now
          </Button>
          <Button
            disabled={sending || !text.trim() || !canPrompt}
            tooltip={canPrompt ? "Queue for the active session" : sendNowReason}
            onClick={() => void submit("prompt", text)}
          >
            Queue
          </Button>
          {canInterrupt ? (
            <Button
              variant="danger"
              size="sm"
              disabled={sending || !busy || !isActive}
              tooltip={interruptReason}
              onClick={() => void submit("interrupt")}
            >
              Interrupt
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
