import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";

/* ------------------------------- helpers -------------------------------- */

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/* -------------------------------- Spinner ------------------------------- */

export function Spinner({ className }: { className?: string }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={cx(
        "inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-zinc-400 border-t-transparent align-[-2px] dark:border-zinc-500 dark:border-t-transparent",
        className,
      )}
    />
  );
}

/* -------------------------------- Button -------------------------------- */

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "ghost" | "danger" | "outline";
  size?: "sm" | "md";
  tooltip?: string;
};

export function Button({
  variant = "outline",
  size = "md",
  tooltip,
  className,
  disabled,
  ...rest
}: ButtonProps) {
  const base =
    "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium transition-colors " +
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 " +
    "disabled:cursor-not-allowed disabled:opacity-40";
  const sizes =
    size === "sm" ? "h-6 px-1.5 text-[11px]" : "h-8 px-2.5 text-[13px] sm:h-9 sm:px-3 sm:text-sm";
  const variants: Record<string, string> = {
    primary: "bg-indigo-600 text-white hover:bg-indigo-500 disabled:hover:bg-indigo-600",
    danger: "bg-red-600/90 text-white hover:bg-red-500",
    outline:
      "border border-zinc-300 bg-white text-zinc-800 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800",
    ghost: "text-zinc-600 hover:bg-zinc-200/70 dark:text-zinc-300 dark:hover:bg-zinc-800",
  };
  const btn = (
    <button
      type="button"
      disabled={disabled}
      className={cx(base, sizes, variants[variant], className)}
      {...rest}
    />
  );
  if (tooltip && disabled) {
    return (
      <span title={tooltip} className="inline-flex">
        {btn}
      </span>
    );
  }
  return tooltip ? <span title={tooltip}>{btn}</span> : btn;
}

/* --------------------------------- Input -------------------------------- */

type InputProps = InputHTMLAttributes<HTMLInputElement> & { label?: string; hint?: string };

export function Input({ label, hint, className, id, ...rest }: InputProps) {
  const gid = id ?? (label ? `f-${label.replace(/\W+/g, "-").toLowerCase()}` : undefined);
  const input = (
    <input
      id={gid}
      className={cx(
        "h-9 w-full rounded-md border border-zinc-300 bg-white px-2.5 text-sm text-zinc-900 outline-none",
        "placeholder:text-zinc-400 focus:border-indigo-500",
        "dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500",
        className,
      )}
      {...rest}
    />
  );
  return label ? (
    <label className="block space-y-1" htmlFor={gid}>
      <span className="meta">{label}</span>
      {input}
      {hint ? <span className="block text-[11px] text-zinc-500">{hint}</span> : null}
    </label>
  ) : (
    input
  );
}

export function Textarea({
  className,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: React.Ref<HTMLTextAreaElement> }) {
  return (
    <textarea
      className={cx(
        "w-full resize-y rounded-md border border-zinc-300 bg-white p-2.5 text-sm text-zinc-900 outline-none",
        "placeholder:text-zinc-400 focus:border-indigo-500",
        "dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500",
        className,
      )}
      {...rest}
    />
  );
}

/* --------------------------------- Badge -------------------------------- */

export function Badge({
  tone = "zinc",
  className,
  children,
}: {
  tone?: "zinc" | "green" | "amber" | "red" | "indigo" | "sky";
  className?: string;
  children: ReactNode;
}) {
  const tones: Record<string, string> = {
    zinc: "bg-zinc-200/70 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
    green: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
    amber: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
    red: "bg-red-500/15 text-red-700 dark:text-red-400",
    indigo: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-400",
    sky: "bg-sky-500/15 text-sky-700 dark:text-sky-400",
  };
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap",
        tones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Dot({ live, className }: { live: boolean; className?: string }) {
  return (
    <span
      className={cx(
        "inline-block h-2 w-2 shrink-0 rounded-full",
        live ? "bg-emerald-500" : "bg-zinc-400 dark:bg-zinc-600",
        className,
      )}
      title={live ? "connected" : "disconnected"}
    />
  );
}

/* --------------------------------- Tabs --------------------------------- */

export interface TabItem {
  id: string;
  label: ReactNode;
}

export function Tabs({
  items,
  value,
  onChange,
  className,
}: {
  items: TabItem[];
  value: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      className={cx("flex gap-1 rounded-md bg-zinc-200/60 p-0.5 dark:bg-zinc-800/70", className)}
    >
      {items.map((it) => (
        <button
          key={it.id}
          role="tab"
          aria-selected={value === it.id}
          onClick={() => onChange(it.id)}
          className={cx(
            "rounded px-2.5 py-1 text-xs font-medium transition-colors",
            value === it.id
              ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-900 dark:text-zinc-100"
              : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200",
          )}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

/* --------------------------------- Dialog ------------------------------- */

export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Focus management runs only when the dialog opens, never on parent
  // re-renders: callers pass inline onClose arrows, so depending on it would
  // re-run this effect on every keystroke and steal focus back into the
  // dialog (previously: the header close button, which is first in DOM order).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    const t = window.setTimeout(() => {
      const root = ref.current;
      if (!root || root.contains(document.activeElement)) return; // don't steal focus
      // Prefer form fields over chrome buttons so dialogs with inputs land on the first field.
      root.querySelector<HTMLElement>("input,textarea,select")?.focus();
    }, 0);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.clearTimeout(t);
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 pt-[10vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        className={cx(
          "w-full rounded-lg border border-zinc-300 bg-white shadow-xl dark:border-zinc-700 dark:bg-zinc-900",
          wide ? "max-w-2xl" : "max-w-md",
        )}
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-2.5 dark:border-zinc-800">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <span className="block h-4 w-4 text-center leading-4">×</span>
          </button>
        </div>
        <div className="space-y-3 px-4 py-3">{children}</div>
        {footer ? (
          <div className="flex justify-end gap-2 border-t border-zinc-200 px-4 py-2.5 dark:border-zinc-800">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------- Collapsible ----------------------------- */

export function Collapsible({
  summary,
  children,
  defaultOpen = false,
  className,
}: {
  summary: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  className?: string;
}) {
  return (
    <details open={defaultOpen} className={cx("group", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 select-none">
        <span className="meta w-3 shrink-0 text-zinc-400 transition-transform group-open:rotate-90">
          ▸
        </span>
        {summary}
      </summary>
      <div className="mt-1.5 pl-4">{children}</div>
    </details>
  );
}

/* --------------------------------- Copy --------------------------------- */

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "ok" | "bad">("idle");
  const copy = async () => {
    let ok = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* http origins (dev hub, LAN) have no async clipboard: classic path */
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {
        ok = false;
      }
    }
    setState(ok ? "ok" : "bad");
    window.setTimeout(() => setState("idle"), 1200);
  };
  const mark = state === "ok" ? "\u2713" : state === "bad" ? "\u2717" : null;
  /* labeled callers keep the old button face; bare usage is a corner icon */
  if (label) {
    return (
      <Button size="sm" variant="ghost" onClick={copy} tooltip="Copy to clipboard">
        {mark ?? label}
      </Button>
    );
  }
  return (
    <button
      type="button"
      onClick={copy}
      title={state === "ok" ? "copied" : state === "bad" ? "copy failed" : "copy to clipboard"}
      aria-label="copy to clipboard"
      className="flex size-5 items-center justify-center rounded border border-zinc-300/70 bg-white/80 text-[10px] leading-none text-zinc-500 backdrop-blur hover:text-zinc-800 dark:border-zinc-700/70 dark:bg-zinc-900/80 dark:text-zinc-400 dark:hover:text-zinc-200"
    >
      {mark ?? <Icon kind="copy" className="size-3" />}
    </button>
  );
}

/* one stroke style for every transcript symbol: pi, people, thinking, tools,
   queue. 24-unit viewBox, currentColor, no fills — sized via className. */
const ICON_PATHS: Record<string, ReactNode> = {
  copy: (
    <>
      <rect x="9" y="9" width="10.5" height="10.5" rx="2" />
      <path d="M5 15V5.5A1.5 1.5 0 0 1 6.5 4H15" />
    </>
  ),
  pi: (
    <>
      <path d="M4 5.5h16" />
      <path d="M9 5.5c-.15 7.5-.55 12-1.25 14.5" />
      <path d="M16.5 5.5c.15 7.5.55 12 1.25 14.5" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M5 20.5a7 7 0 0 1 14 0" />
    </>
  ),
  brain: (
    <>
      <path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 1.98-3A2.5 2.5 0 0 1 9.5 2Z" />
      <path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-1.98-3A2.5 2.5 0 0 0 14.5 2Z" />
    </>
  ),
  wrench: (
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  ),
  hourglass: (
    <>
      <path d="M5 22h14" />
      <path d="M5 2h14" />
      <path d="M17 22v-4.17a2 2 0 0 0-.59-1.41L12 12l-4.41 4.41A2 2 0 0 0 7 17.83V22" />
      <path d="M7 2v4.17a2 2 0 0 0 .59 1.41L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2" />
    </>
  ),
  /* three-quarter arc: spin it for active/working */
  spinner: <path d="M21 12a9 9 0 1 1-9-9" />,
  /* crescent: connected, nothing running (solid: stroked reads as a "C") */
  idle: (
    <path
      d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"
      fill="currentColor"
      stroke="none"
    />
  ),
  /* slashed circle: disconnected */
  offline: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m5.6 5.6 12.8 12.8" />
    </>
  ),
};

export type IconKind = keyof typeof ICON_PATHS;

export function Icon({ kind, className, title }: { kind: string; className?: string; title?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cx("inline-block size-3.5 shrink-0 align-[-2px]", className)}
      role={title ? "img" : "presentation"}
      aria-label={title}
    >
      {title ? <title>{title}</title> : null}
      {ICON_PATHS[kind]}
    </svg>
  );
}

/* session liveness without words: spinner = working, crescent = connected and
 * idle, slashed circle = disconnected. the words live in the tooltip */
export function SessionStateGlyph({ busy, online }: { busy: boolean; online: boolean }) {
  const label = busy ? "active" : online ? "idle" : "offline";
  return busy ? (
    <Icon kind="spinner" title={label} className="size-3.5 animate-spin text-emerald-500" />
  ) : online ? (
    <Icon kind="idle" title={label} className="size-3.5 text-sky-400" />
  ) : (
    /* offline is a failure state, not a neutral one: it must read at a glance
       (zinc-on-dark was invisible, which is why drops looked like nothing) */
    <Icon kind="offline" title={label} className="size-3.5 text-red-500" />
  );
}
