/*
 * User settings: one localStorage blob, one tiny store, applied to <html>.
 *
 * Palettes and dark mode are pure CSS variable/class flips (see themes.css
 * and index.css), so applying a setting never needs a re-render. Components
 * that *read* settings for behavior (tool card defaults, the clock) subscribe
 * with useSettings() and re-render live.
 *
 * URL pins (?theme=dark&palette=dracula) take precedence without writing
 * storage - links and screenshot scripts stay ephemeral. Legacy single keys
 * from pre-settings builds migrate on first read.
 */
import { useSyncExternalStore } from "react";

export type Palette = "default" | "catppuccin" | "dracula" | "badwolf";
export const PALETTES: Palette[] = ["default", "catppuccin", "dracula", "badwolf"];
export type Mode = "system" | "light" | "dark";
/** which tool cards start expanded: every call, code edits only, or none */
export type ToolExpand = "all" | "code" | "none";

export interface Settings {
  mode: Mode;
  palette: Palette;
  toolExpand: ToolExpand;
  thinkingOpen: boolean;
  /** 24-hour clock instead of the locale default */
  clock24: boolean;
}

const KEY = "pi-hub:settings";

export const DEFAULT_SETTINGS: Settings = {
  mode: "system",
  palette: "default",
  toolExpand: "code",
  thinkingOpen: false,
  clock24: false,
};

function valid(v: Partial<Settings>): Partial<Settings> {
  const out: Partial<Settings> = {};
  if (v.mode === "system" || v.mode === "light" || v.mode === "dark") out.mode = v.mode;
  if (v.palette && (PALETTES as string[]).includes(v.palette)) out.palette = v.palette as Palette;
  if (v.toolExpand === "all" || v.toolExpand === "code" || v.toolExpand === "none") out.toolExpand = v.toolExpand;
  if (typeof v.thinkingOpen === "boolean") out.thinkingOpen = v.thinkingOpen;
  if (typeof v.clock24 === "boolean") out.clock24 = v.clock24;
  return out;
}

function loadRaw(): Settings {
  let s: Settings = { ...DEFAULT_SETTINGS };
  try {
    // pre-settings builds stored theme and palette under their own keys
    const legacyMode = localStorage.getItem("pi-hub:theme");
    const legacyPalette = localStorage.getItem("pi-hub:palette");
    if (legacyMode === "dark" || legacyMode === "light") s.mode = legacyMode;
    if (legacyPalette && (PALETTES as string[]).includes(legacyPalette)) s.palette = legacyPalette as Palette;
  } catch {
    /* storage may be blocked */
  }
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) s = { ...s, ...valid(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    /* corrupt blob: defaults stand */
  }
  try {
    const q = new URLSearchParams(location.search);
    const mode = q.get("theme");
    const pal = q.get("palette");
    if (mode === "dark" || mode === "light") s.mode = mode;
    if (pal && (PALETTES as string[]).includes(pal)) s.palette = pal as Palette;
  } catch {
    /* url shape guard */
  }
  return s;
}

let current: Settings = loadRaw();
const subs = new Set<() => void>();

function emit(): void {
  for (const f of subs) f();
}

export function settings(): Settings {
  return current;
}

function applyMode(mode: Mode): void {
  const dark = mode === "dark" || (mode === "system" && !window.matchMedia?.("(prefers-color-scheme: light)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

export function applySettings(s: Settings): void {
  applyMode(s.mode);
  if (s.palette === "default") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = s.palette;
}

// paint before first render: a reload must not flash the wrong palette
applySettings(current);
window.matchMedia?.("(prefers-color-scheme: light)").addEventListener?.("change", () => {
  if (current.mode === "system") {
    applyMode("system");
    emit();
  }
});

export function setSettings(patch: Partial<Settings>): void {
  current = { ...current, ...valid(patch) };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* ignore */
  }
  applySettings(current);
  emit();
}

export function useSettings(): Settings {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
    settings,
    settings,
  );
}
