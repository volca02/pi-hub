import type { ReactNode } from "react";
import { setSettings, useSettings, PALETTES, type Mode, type ToolExpand } from "../lib/settings";
import { Badge, cx } from "./ui";

/* Settings: small, honest, live. Every control writes the store and applies
 * immediately - no save button, no reload, nothing to lose by navigating. */

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-zinc-100 py-3 last:border-0 dark:border-zinc-800/70">
      <div className="min-w-0">
        <div className="text-[13px] font-medium">{label}</div>
        {hint ? <div className="meta mt-0.5">{hint}</div> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<[T, string]>;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-700">
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          onClick={() => onChange(v)}
          className={cx(
            "px-2.5 py-1 text-xs font-medium transition-colors",
            value === v
              ? "bg-zinc-800 text-white dark:bg-zinc-200 dark:text-zinc-900"
              : "bg-transparent text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800/60",
          )}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="mono rounded border border-zinc-300 bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
      {children}
    </kbd>
  );
}

export default function SettingsView() {
  const s = useSettings();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-xl px-4 py-4">
        <h2 className="mono mb-1 text-[11px] uppercase tracking-wide text-zinc-400 dark:text-zinc-500">Appearance</h2>
        <div className="mb-5 rounded-xl border border-zinc-200 bg-white px-4 dark:border-zinc-800 dark:bg-zinc-900">
          <Row label="Mode" hint="System follows your OS">
            <Seg<Mode>
              label="Color mode"
              value={s.mode}
              options={[
                ["system", "System"],
                ["light", "Light"],
                ["dark", "Dark"],
              ]}
              onChange={(mode) => setSettings({ mode })}
            />
          </Row>
          <Row label="Palette" hint="Recolors the whole interface; status colors keep their meaning">
            <Seg
              label="Palette"
              value={s.palette}
              options={PALETTES.map((p) => [p, p === "default" ? "Zinc" : p[0].toUpperCase() + p.slice(1)] as const)}
              onChange={(palette) => setSettings({ palette })}
            />
          </Row>
        </div>

        <h2 className="mono mb-1 text-[11px] uppercase tracking-wide text-zinc-400 dark:text-zinc-500">Transcript</h2>
        <div className="mb-5 rounded-xl border border-zinc-200 bg-white px-4 dark:border-zinc-800 dark:bg-zinc-900">
          <Row label="Tool calls open for" hint="What starts expanded when a session renders; clicking any card toggles it">
            <Seg<ToolExpand>
              label="Tool expansion"
              value={s.toolExpand}
              options={[
                ["all", "Everything"],
                ["code", "Code edits"],
                ["none", "Nothing"],
              ]}
              onChange={(toolExpand) => setSettings({ toolExpand })}
            />
          </Row>
          <Row label="Thinking blocks" hint="Pi's reasoning traces">
            <Seg
              label="Thinking"
              value={s.thinkingOpen ? "open" : "closed"}
              options={[
                ["closed", "Collapsed"],
                ["open", "Open"],
              ]}
              onChange={(v) => setSettings({ thinkingOpen: v === "open" })}
            />
          </Row>
        </div>

        <h2 className="mono mb-1 text-[11px] uppercase tracking-wide text-zinc-400 dark:text-zinc-500">Keyboard</h2>
        <div className="mb-5 rounded-xl border border-zinc-200 bg-white px-4 dark:border-zinc-800 dark:bg-zinc-900">
          <Row label="Jump to session" hint="Anywhere outside a text field"><Kbd>s</Kbd></Row>
          <Row label="Leave the composer" hint="Esc blurs; menus consume Esc first when open"><Kbd>Esc</Kbd></Row>
          <Row label="Steer while generating" hint="Plain Enter injects into the current generation"><Kbd>&#9166;</Kbd></Row>
          <Row label="Queue while generating" hint="Or long-press Send on touch"><Kbd>Alt</Kbd>+<Kbd>&#9166;</Kbd></Row>
        </div>

        <h2 className="mono mb-1 text-[11px] uppercase tracking-wide text-zinc-400 dark:text-zinc-500">Clock</h2>
        <div className="mb-5 rounded-xl border border-zinc-200 bg-white px-4 dark:border-zinc-800 dark:bg-zinc-900">
          <Row label="Timestamps" hint="Applied to transcript rows">
            <Seg
              label="Clock format"
              value={s.clock24 ? "24" : "loc"}
              options={[
                ["loc", "Locale"],
                ["24", "24-hour"],
              ]}
              onChange={(v) => setSettings({ clock24: v === "24" })}
            />
          </Row>
        </div>

        <div className="meta flex items-center gap-2">
          <Badge tone="zinc">web {typeof __BUILD__ === "string" ? __BUILD__ : ""}</Badge>
          <span>settings live in this browser only</span>
        </div>
      </div>
    </div>
  );
}
