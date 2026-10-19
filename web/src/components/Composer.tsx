import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errMsg } from "../lib/api";
import {
  createPasteStore,
  expandPastes,
  hasPasteTokens,
  pasteToken,
  tokenRanges,
  shouldBlockPaste,
  wholeTokenDeletion,
} from "../lib/pastes";
import { readDraft, writeDraft } from "../lib/util";
import type { PasteStore } from "../lib/pastes";
import type { Command, SessionSummary, SlashCommand } from "../types";
import { Button, SessionStateGlyph, Spinner, Textarea, cx } from "./ui";

/** per-session draft prompts, kept for the lifetime of the page */
const drafts = new Map<string, string>();

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

/* hub-native menu entries: pi's getCommands() lists what a prompt CAN run
 * (extension commands, prompt templates, skills); these two are hub command
 * kinds instead, always available when the runtime advertises them */
const HUB_COMMANDS: Array<SlashCommand & { capability: string; kind: "interrupt" | "compact" }> = [
  { name: "stop", description: "interrupt what Pi is generating", source: "hub", capability: "interrupt", kind: "interrupt" },
  { name: "compact", description: "compact the session context", source: "hub", capability: "compact", kind: "compact" },
];

const idem = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Paste-token presentation. A textarea cannot style substrings, so tokens
 * are painted over: the field's metrics are mirrored into an invisible
 * <pre>, each token's rendered box is measured with a Range (fixed-position
 * coordinates, per-line rects for the rare wrapped token), and an opaque
 * pill of exactly that size covers the raw bracket text. Same math drives
 * the hover preview underneath. Everything here is cosmetic and
 * best-effort: a stale box self-heals on the next scroll, resize, or edit.
 */
interface TokenBox {
  token: string;
  label: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

function tokenLabel(token: string): string {
  const m = /^\[paste#(\d+) (\d+) lines? ([\d.]+(?:B|KB))\]$/.exec(token);
  if (!m) return token;
  // tighter than the raw token so the label always fits the pill it covers
  return `\u29c9 paste#${m[1]} \u00b7 ${m[2]}${m[2] === "1" ? "ln" : "ln"} \u00b7 ${m[3]}`;
}

function usePasteBlocks(
  areaRef: React.RefObject<HTMLTextAreaElement | null>,
  mirrorRef: React.RefObject<HTMLPreElement | null>,
  text: string,
  store: PasteStore,
) {
  const [boxes, setBoxes] = useState<TokenBox[]>([]);
  const [hover, setHover] = useState<{ token: string; content: string; x: number; y: number } | null>(null);

  const measure = useCallback((): ((from: number, to: number) => DOMRectList | null) | null => {
    const ta = areaRef.current;
    const mirror = mirrorRef.current;
    if (!ta || !mirror) return null;
    // clone the textarea's text metrics so wrapping and positions match
    const cs = getComputedStyle(ta);
    const taRect = ta.getBoundingClientRect();
    Object.assign(mirror.style, {
      // fixed, not absolute: the copied coordinates are viewport-based
      // (getBoundingClientRect), and any positioned ancestor would rebase
      // an absolute box and silently offset every measurement
      position: "fixed",
      left: `${taRect.left}px`,
      top: `${taRect.top}px`,
      width: `${taRect.width}px`,
      boxSizing: "border-box",
      // explicit longhands: the computed `font` shorthand is unreliable in
      // some engines, and a wrong font here misplaces every measured box
      fontFamily: cs.fontFamily,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      fontStyle: cs.fontStyle,
      fontStretch: cs.fontStretch,
      fontVariant: cs.fontVariant,
      lineHeight: cs.lineHeight,
      letterSpacing: cs.letterSpacing,
      padding: cs.padding,
      borderWidth: cs.borderWidth,
      borderStyle: "solid",
      whiteSpace: "pre-wrap",
      wordBreak: cs.wordBreak,
      margin: "0",
      // opacity, NOT visibility: hidden elements report zero-size rects
      opacity: "0",
      pointerEvents: "none",
    } as Partial<CSSStyleDeclaration>);
    mirror.textContent = text;
    mirror.scrollTop = 0;
    const node = mirror.firstChild;
    if (!node) return null;
    return (from: number, to: number) => {
      const len = node.textContent?.length ?? 0;
      const range = document.createRange();
      range.setStart(node, Math.min(from, len));
      range.setEnd(node, Math.min(to, len));
      return range.getClientRects();
    };
  }, [areaRef, mirrorRef, text]);

  const relayout = useCallback(() => {
    const ta = areaRef.current;
    const ranges = tokenRanges(text);
    if (!ta || ranges.length === 0) {
      setBoxes((prev) => (prev.length ? [] : prev));
      return;
    }
    const rectFor = measure();
    if (!rectFor) {
      setBoxes((prev) => (prev.length ? [] : prev));
      return;
    }
    const scroll = ta.scrollTop;
    const out: TokenBox[] = [];
    for (const r of ranges) {
      const rects = rectFor(r.from, r.to);
      if (!rects || rects.length === 0) continue;
      // one pill per visual line; only the first carries the label
      for (let line = 0; line < rects.length; line++) {
        const rc = rects[line];
        out.push({
          token: r.token,
          label: line === 0 ? tokenLabel(r.token) : "",
          left: rc.left,
          top: rc.top - scroll,
          width: rc.width,
          height: rc.height,
        });
      }
    }
    setBoxes(out);
  }, [areaRef, measure, text]);

  // repaint chips whenever content, field geometry, or the field's own
  // scroll changes (before paint, so pills never flash raw text)
  useLayoutEffect(() => {
    relayout();
    const ta = areaRef.current;
    if (!ta) return;
    const ro = new ResizeObserver(relayout);
    ro.observe(ta);
    return () => ro.disconnect();
  }, [relayout, areaRef]);

  const onMove = useCallback(
    (e: React.MouseEvent<HTMLTextAreaElement>) => {
      const ta = areaRef.current;
      const ranges = tokenRanges(text);
      if (!ta || ranges.length === 0) {
        setHover(null);
        return;
      }
      const rectFor = measure();
      if (!rectFor) return;
      const scroll = ta.scrollTop;
      for (const r of ranges) {
        const rects = rectFor(r.from, r.to);
        const first = rects?.[0];
        const last = rects?.[rects.length - 1];
        if (!first || !last) continue;
        const top = first.top - scroll;
        const bottom = last.bottom - scroll;
        if (e.clientY >= top - 2 && e.clientY <= bottom + 2) {
          const content = store.stash.get(r.token);
          setHover({
            token: r.token,
            content:
              content === undefined
                ? "(this block's content is no longer in memory - it will go as the literal text)"
                : content.length > 2400
                  ? content.slice(0, 2400) + `\n\u2026 [${content.length - 2400} more chars]`
                  : content,
            x: Math.min(e.clientX + 14, window.innerWidth - 440),
            y: Math.min(e.clientY + 16, window.innerHeight - 280),
          });
          return;
        }
      }
      setHover(null);
    },
    [areaRef, measure, store, text],
  );

  const onLeave = useCallback(() => setHover(null), []);
  const onScroll = useCallback(() => {
    setHover(null);
    relayout();
  }, [relayout]);

  return { boxes, hover, onMove, onLeave, onScroll };
}

export default function Composer({
  session,
  capabilities,
  piCommands,
  onSubmitted,
}: {
  session: SessionSummary;
  /** capabilities advertised by the session installation's connected runtime */
  capabilities: string[];
  /** pi's accessible command registry (agent.commands stamps) */
  piCommands: SlashCommand[];
  onSubmitted: () => void;
}) {
  const [text, setText] = useState(() => readDraft(session.id));
  const pastes = useRef(createPasteStore());
  /* how a send behaves while Pi is generating: inject into the current
     generation (steer) or line up behind it (queue). pi owns both
     mechanisms; the hub only ever names the intent */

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

  const isSubagent = !!session.parent_session_id;
  const canPrompt = capabilities.includes("prompt") && !isSubagent;
  const isActive = session.state === "active";

  const post = useCallback(
    async (kind: string, payload: Record<string, unknown>, clear = false) => {
      setSending(true);
      setError(null);
      try {
        await api.post<{ command: Command }>(`/sessions/${encodeURIComponent(session.id)}/commands`, {
          kind,
          payload,
          idempotency_key: idem(),
        });
        if (clear) {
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

  const submit = useCallback(
    // paste-block tokens expand back to their stashed originals here and
    // only here - everything above this line treats the token as the text.
    // mode decides what happens while generating: steer injects into the
    // running generation (plain Enter, like the terminal), follow_up
    // queues behind it (Alt+Enter / Alt+click). Idle sends carry no intent
    (body: string, mode: "steer" | "follow_up" = "steer") =>
      void post(
        "prompt",
        {
          // expand, then shed any whitespace padding (edge trim only -
          // spaces the user wrote around a mid-text token are theirs)
          text: expandPastes(body, pastes.current).trim(),
          ...(session.busy && mode === "steer" ? { deliver_as: "steer" } : {}),
        },
        true,
      ),
    [post, session.busy],
  );

  const mirrorRef = useRef<HTMLPreElement>(null);
  const { boxes, hover, onMove, onLeave, onScroll } = usePasteBlocks(areaRef, mirrorRef, text, pastes.current);

  /* Alt visibly flips the send button between its two busy meanings -
     Steer and Queue - so the modifier is never a leap of faith. Tracked at
     the document level (the key is pressed regardless of focus), and
     released on window blur so an alt-tab never strands the label */
  const [altDown, setAltDown] = useState(false);
  /* touch long-press on Send = the thumb's Alt: hold past the timer and the
     button relabels to Queue, releasing fires a follow-up. mouse pointers
     never arm it - desktop already has a real modifier */
  const holdTimer = useRef<number | null>(null);
  const holdConsumed = useRef(false);
  const [holdQueue, setHoldQueue] = useState(false);
  const cancelHold = useCallback(() => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = null;
    setHoldQueue(false);
  }, []);
  const startHold = (e: React.PointerEvent<HTMLButtonElement>) => {
    cancelHold();
    if (e.pointerType === "mouse" || !session.busy) return;
    holdConsumed.current = false;
    holdTimer.current = window.setTimeout(() => setHoldQueue(true), 400);
  };
  const releaseHold = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = null;
    if (holdQueue && e.pointerType !== "mouse") {
      holdConsumed.current = true;
      setHoldQueue(false);
      if (text.trim() && canPrompt && !sending) submit(text, "follow_up");
    }
  };
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltDown(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltDown(false);
    };
    const off = () => setAltDown(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", off);
    };
  }, []);

  /* big pastes collapse to a [paste#N ...] token (pi's trick): one
   * backspace deletes the whole paste instead of scrolling through it */
  const onPaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (e.currentTarget.disabled) return; // programmatic paste on a read-only composer: drop it
    const incoming = e.clipboardData.getData("text");
    if (!shouldBlockPaste(incoming)) return;
    e.preventDefault();
    const el = areaRef.current;
    const token = pasteToken(pastes.current, incoming);
    // real spaces around the token: the pill must not glue itself to
    // whatever is typed next, and only content can create that margin.
    // The send path trims padding whitespace off the expanded message
    const insert = ((ch: string | undefined) => (ch && !/\s/.test(ch) ? " " : ""))(
      el?.value.slice(Math.max(0, (el?.selectionStart ?? el?.value.length) - 1), (el?.selectionStart ?? el?.value.length)),
    ) + token + " ";
    if (!el) {
      setText((t) => t + insert);
      return;
    }
    const caretAt = el.selectionStart ?? el.value.length;
    const before = el.value;
    // execCommand keeps the browser undo stack intact for token inserts;
    // where it is gone, splice manually at the caret
    el.focus();
    document.execCommand("insertText", false, insert);
    if (el.value === before) {
      setText(before.slice(0, caretAt) + insert + before.slice(el.selectionEnd ?? caretAt));
      requestAnimationFrame(() => el.setSelectionRange(caretAt + insert.length, caretAt + insert.length));
    } else {
      requestAnimationFrame(() => el.setSelectionRange(caretAt + insert.length, caretAt + insert.length));
    }
  }, []);

  /* ---- "/" command menu ---- */
  const [menuSel, setMenuSel] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const slashMatch = canPrompt ? /^\/([\w-]*)$/.exec(text) : null;
  const slashQuery = !menuClosed && slashMatch ? slashMatch[1] : null;
  const menu = useMemo(() => {
    if (slashQuery === null) return [];
    const hub = HUB_COMMANDS.filter((c) => capabilities.includes(c.capability));
    const pi = piCommands.filter((c) => !HUB_COMMANDS.some((h) => h.name === c.name));
    return [...hub, ...pi].filter((c) => c.name.startsWith(slashQuery));
  }, [slashQuery, piCommands, capabilities]);
  const menuOpen = slashQuery !== null && menu.length > 0;

  /* every new query starts selection at the first hit */
  useEffect(() => {
    setMenuSel(0);
    setMenuClosed(false);
  }, [slashQuery, piCommands]);

  const choose = useCallback(
    (cmd: SlashCommand & { kind?: "interrupt" | "compact" }) => {
      if (cmd.kind) {
        void post(cmd.kind, {});
        setText("");
        return;
      }
      setText(`/${cmd.name} `);
      areaRef.current?.focus();
    },
    [post],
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

  const setThinking = useCallback(
    (level: string) => void post("set_thinking", { level }),
    [post],
  );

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

      <div className="relative flex items-end gap-2">
        {menuOpen ? (
          <ul
            id="pihub-slash-menu"
            role="listbox"
            aria-label="slash commands"
            className="absolute inset-x-0 bottom-full z-20 mb-1 max-h-60 overflow-auto rounded-lg border border-zinc-300 bg-white shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
          >
            {menu.map((c, i) => (
              <li key={c.name} role="presentation">
                <button
                  role="option"
                  aria-selected={i === menuSel}
                  // preventDefault keeps the textarea from blurring pre-click
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(c)}
                  className={cx(
                    "flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left",
                    i === menuSel ? "bg-indigo-500/10" : "hover:bg-zinc-100 dark:hover:bg-zinc-800",
                  )}
                >
                  <span className="mono shrink-0 text-[12px] font-medium text-indigo-600 dark:text-indigo-300">
                    /{c.name}
                  </span>
                  {c.description ? (
                    <span className="min-w-0 truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                      {c.description}
                    </span>
                  ) : null}
                  {c.source && c.source !== "extension" ? (
                    <span className="meta ml-auto shrink-0">{c.source}</span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <Textarea
          ref={areaRef}
          rows={2}
          className="min-w-0 flex-1"
          role="combobox"
          aria-expanded={menuOpen}
          aria-controls="pihub-slash-menu"
          value={text}
          placeholder={
            canPrompt
              ? "Message Pi…  / for commands · Enter to send"
              : isSubagent
                ? "Subagents are driven by their parent - prompt the parent session"
                : "This runtime does not accept remote prompts"
          }
          disabled={!canPrompt}
          onPaste={onPaste}
          onMouseMove={onMove}
          onMouseLeave={onLeave}
          onScroll={onScroll}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            /* a paste token is one object: a single Backspace at its end or
             * Delete at its start removes the whole thing, never a piece */
            if (e.key === "Backspace" || e.key === "Delete") {
              const el = e.currentTarget;
              const cut = wholeTokenDeletion(el.value, el.selectionStart ?? 0, el.selectionEnd ?? 0, e.key);
              if (cut) {
                e.preventDefault();
                setText(el.value.slice(0, cut.from) + el.value.slice(cut.to));
                requestAnimationFrame(() => el.setSelectionRange(cut.from, cut.from));
                return;
              }
            }
            if (e.key === "Escape" && !menuOpen) {
              e.currentTarget.blur();
              return;
            }
            if (menuOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const d = e.key === "ArrowDown" ? 1 : -1;
                setMenuSel((s) => (s + d + menu.length) % menu.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                choose(menu[Math.max(0, Math.min(menuSel, menu.length - 1))]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMenuClosed(true);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit(textRef.current, e.altKey ? "follow_up" : "steer");
            }
          }}
        />
        <Button
          variant="primary"
          className="shrink-0 justify-center text-center min-w-[68px]"
          disabled={sending || !text.trim() || !canPrompt}
          tooltip={
            canPrompt
              ? session.busy
                ? altDown
                  ? "Queue: runs after the current generation finishes"
                  : "Steer: injected into the current generation. Hold Alt to queue as a follow-up instead"
                : "Send to Pi"
              : "Runtime does not advertise the prompt capability"
          }
          onPointerDown={startHold}
          onPointerUp={releaseHold}
          onPointerLeave={cancelHold}
          onPointerCancel={cancelHold}
          onContextMenu={(e) => e.preventDefault()}
          onClick={(e) => {
            if (holdConsumed.current) {
              holdConsumed.current = false;
              return;
            }
            submit(text, e.altKey ? "follow_up" : "steer");
          }}
        >
          {sending ? <Spinner /> : null}{" "}
          {session.busy ? (altDown || holdQueue ? "Queue" : "Steer") : "Send"}
        </Button>
      </div>

      {hasPasteTokens(text) ? <pre ref={mirrorRef} aria-hidden className="fixed left-0 top-0 m-0 opacity-0" /> : null}
      {boxes.map((b, i) => (
        <div
          key={`${b.token}:${i}`}
          aria-hidden
          data-testid="paste-chip"
          className="pointer-events-none fixed z-40 flex items-center justify-center overflow-hidden rounded-[5px] border border-violet-500/50 bg-white shadow-sm dark:bg-zinc-900"
          /* inflate past the glyph band on every side: the box must fully
             contain the raw text it replaces, corners included */
          style={{ left: b.left - 2, top: b.top - 2, width: b.width + 4, height: b.height + 4 }}
        >
          {b.label ? <span className="mono text-[10px] leading-none whitespace-nowrap text-violet-700 dark:text-violet-300">{b.label}</span> : null}
        </div>
      ))}
      {hover ? (
        <div
          data-testid="paste-hover"
          className="fixed z-50 max-h-[260px] w-[420px] max-w-[92vw] overflow-auto rounded-md border border-zinc-300 bg-zinc-50 p-2 shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
          style={{ left: hover.x, top: hover.y }}
        >
          <div className="meta mb-1">{tokenLabel(hover.token)}</div>
          <pre className="mono m-0 whitespace-pre-wrap break-words text-[10.5px] leading-snug">{hover.content}</pre>
        </div>
      ) : null}

      <div className="mt-1 flex flex-wrap items-center gap-2">
        <SessionStateGlyph busy={!!session.busy} online={isActive} />
        {hasPasteTokens(text) ? (
          <span className="meta" title="Each [paste#N ...] token expands back to its full text when you send; backspace deletes one in a single keystroke">
            {(text.match(/\[paste#\d+ \d+ lines? [\d.]+(?:B|KB)\]/g) ?? []).length} paste block(s) expand on send
          </span>
        ) : null}
        {capabilities.includes("set_thinking") ? (
          <label className="meta inline-flex items-center gap-1" title="Pi's requested thinking level (applies immediately). Some models reason on their own even at off - then the transcript shows thinking regardless.">
            thinking
            <select
              id="pihub-thinking"
              className="mono rounded border border-zinc-300 bg-transparent px-1 py-0.5 text-[11px] text-zinc-600 disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-300"
              value={session.thinking_level ?? ""}
              disabled={sending}
              onChange={(e) => setThinking(e.target.value)}
            >
              {session.thinking_level && !THINKING_LEVELS.includes(session.thinking_level) ? (
                <option value={session.thinking_level}>{session.thinking_level}</option>
              ) : null}
              {THINKING_LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
    </div>
  );
}
