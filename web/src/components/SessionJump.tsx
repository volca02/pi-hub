import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "../types";
import { relTime, sessionLabel } from "../lib/util";
import { SessionStateGlyph, cx } from "./ui";

/**
 * Keyboard session jump (`s`). Fuzzy-ish filter over everything the sidebar
 * shows; Enter picks. The mouse has the sidebar - this exists so hands stay
 * on the keys.
 */
export default function SessionJump({
  sessions,
  onPick,
  onClose,
}: {
  sessions: SessionSummary[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const list = useMemo(() => {
    const term = q.trim().toLowerCase();
    const match = (s: SessionSummary) =>
      !term ||
      [s.name, s.cwd, s.machine_name, s.id, s.model]
        .filter(Boolean)
        .some((v) => (v as string).toLowerCase().includes(term));
    return sessions
      .filter(match)
      .sort((a, b) => Number(b.busy ?? false) - Number(a.busy ?? false) || ((b.last_event_at ?? "") > (a.last_event_at ?? "") ? 1 : -1))
      .slice(0, 12);
  }, [sessions, q]);

  useEffect(() => setSel(0), [q]);

  return (
    <div className="fixed inset-0 z-50 bg-black/50" onClick={onClose}>
      <div
        className="mx-auto mt-[12vh] w-[min(560px,92vw)] rounded-xl border border-black/10 bg-raised p-2 shadow-2xl dark:border-white/10"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => (list.length ? (s + 1) % list.length : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => (list.length ? (s - 1 + list.length) % list.length : 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              const hit = list[sel];
              if (hit) onPick(hit.id);
            }
          }}
          placeholder="jump to session… (Esc to close)"
          className="w-full rounded-lg bg-transparent px-2 py-1.5 text-sm outline-none"
        />
        {list.length === 0 ? (
          <p className="meta px-2 py-2">no session matches</p>
        ) : (
          <ul className="max-h-[50vh] overflow-y-auto">
            {list.map((s, i) => (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => onPick(s.id)}
                  className={cx(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm",
                    i === sel ? "bg-violet-500/15 text-violet-800 dark:text-violet-200" : "hover:bg-black/5 dark:hover:bg-white/5",
                  )}
                >
                  <SessionStateGlyph busy={Boolean(s.busy)} online={s.state === "active"} />
                  <span className="min-w-0 flex-1 truncate">{sessionLabel(s)}</span>
                  <span className="meta shrink-0">
                    {s.machine_name} · {relTime(s.last_event_at ?? s.updated_at)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
