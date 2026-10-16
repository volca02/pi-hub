import { useCallback, useEffect, useRef, useState } from "react";
import { api, errMsg } from "../lib/api";
import { readDraft, writeDraft } from "../lib/util";
import type { Command, SessionSummary } from "../types";
import { Badge, Button, Spinner, Textarea } from "./ui";

/** per-session draft prompts, kept for the lifetime of the page */
const drafts = new Map<string, string>();

export default function Composer({
  session,
  capabilities,
  onSubmitted,
}: {
  session: SessionSummary;
  /** capabilities advertised by the session installation's connected runtime */
  capabilities: string[];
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
  const isActive = session.state === "active";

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

  /* One send op: the server dispatches to the runtime now or keeps it queued
     (one in-flight per runtime) and delivers it when Pi is free. The queued
     prompts render in the transcript, not here. */
  return (
    <div className="safe-b shrink-0 border-t border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900/60">
      {error ? (
        <p role="alert" className="mb-1.5 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}

      <div className="flex items-end gap-2">
        <Textarea
          ref={areaRef}
          rows={2}
          className="min-w-0 flex-1"
          value={text}
          placeholder={
            canPrompt
              ? "Message Pi…  Enter to send · Shift+Enter for newline"
              : "This runtime does not accept remote prompts"
          }
          disabled={!canPrompt}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit("prompt", textRef.current);
            }
          }}
        />
        <Button
          variant="primary"
          className="shrink-0"
          disabled={sending || !text.trim() || !canPrompt}
          tooltip={
            canPrompt
              ? session.busy
                ? "Pi is generating — this will queue and run when it is free"
                : "Send to Pi"
              : "Runtime does not advertise the prompt capability"
          }
          onClick={() => void submit("prompt", text)}
        >
          {sending ? <Spinner /> : null} Send
        </Button>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <Badge tone={isActive ? "green" : session.state === "offline" ? "amber" : "zinc"}>
          {session.state}
        </Badge>
        {session.busy ? <Badge tone="amber">generating</Badge> : null}
      </div>
    </div>
  );
}
