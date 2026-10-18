const KEY = "pi-hub:theme";

export type Theme = "dark" | "light";

export function systemTheme(): Theme {
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function currentTheme(): Theme {
  // ?theme=dark pins for this tab (links, demos, screenshots) before storage
  try {
    const q = new URLSearchParams(window.location.search).get("theme");
    if (q === "dark" || q === "light") return q;
  } catch {
    /* url shape guard */
  }
  try {
    const v = localStorage.getItem(KEY);
    if (v === "dark" || v === "light") return v;
  } catch {
    /* storage may be blocked */
  }
  return systemTheme();
}

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

export function toggleTheme(): Theme {
  const next: Theme = currentTheme() === "dark" ? "light" : "dark";
  try {
    localStorage.setItem(KEY, next);
  } catch {
    /* ignore */
  }
  applyTheme(next);
  return next;
}

/* ------------------------------- palettes -------------------------------- */

const PALETTE_KEY = "pi-hub:palette";

export type Palette = "default" | "catppuccin" | "dracula" | "badwolf";
export const PALETTES: Palette[] = ["default", "catppuccin", "dracula", "badwolf"];

export function currentPalette(): Palette {
  try {
    const q = new URLSearchParams(window.location.search).get("palette");
    if (q && (PALETTES as string[]).includes(q)) return q as Palette;
  } catch {
    /* url shape guard */
  }
  try {
    const v = localStorage.getItem(PALETTE_KEY);
    if (v && (PALETTES as string[]).includes(v)) return v as Palette;
  } catch {
    /* storage may be blocked */
  }
  return "default";
}

export function applyPalette(p: Palette): void {
  if (p === "default") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = p;
}

export function setPalette(p: Palette): void {
  try {
    localStorage.setItem(PALETTE_KEY, p);
  } catch {
    /* ignore */
  }
  applyPalette(p);
}

export function cyclePalette(): Palette {
  const next = PALETTES[(PALETTES.indexOf(currentPalette()) + 1) % PALETTES.length];
  setPalette(next);
  return next;
}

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
  return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function fmtBytes(n: number | null | undefined): string {
  if (typeof n !== "number") return "—";
  if (n < 1024) return `${n}`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}k`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}
