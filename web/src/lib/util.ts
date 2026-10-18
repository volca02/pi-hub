import { settings } from "./settings";

/* --------------------------- draft prompt store -------------------------- */

const DRAFT_PREFIX = "pi-hub:draft:";

export function readDraft(sessionId: string): string {
  try {
    return localStorage.getItem(DRAFT_PREFIX + sessionId) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(sessionId: string, text: string): void {
  try {
    if (text) localStorage.setItem(DRAFT_PREFIX + sessionId, text);
    else localStorage.removeItem(DRAFT_PREFIX + sessionId);
  } catch {
    /* ignore */
  }
}

/* --------------------------------- misc --------------------------------- */

/** Human label for a session: pi's name, else the project directory, else
 * a short id. Raw UUIDs are unreadable in a list. */
export function sessionLabel(s: {
  name?: string | null;
  cwd?: string | null;
  native_id?: string | null;
  id: string;
}): string {
  if (s.name) return s.name;
  const dir = s.cwd ? s.cwd.replace(/\/+$/, "").split("/").pop() : "";
  if (dir) return dir;
  return (s.native_id || s.id).slice(0, 12);
}

export function relTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 45) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toLocaleDateString();
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return String(iso);
  // settings.clock24 overrides the locale default; Shell subscribes to the
  // settings store so open views re-render live when it flips
  return new Date(t).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    ...(settings().clock24 ? { hour12: false } : {}),
  });
}

export function fmtBytes(n: number | null | undefined): string {
  if (typeof n !== "number") return "—";
  if (n < 1024) return `${n}`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}k`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}