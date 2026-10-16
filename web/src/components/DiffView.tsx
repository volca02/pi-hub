import { diffWords } from "diff";
import { useMemo } from "react";

/*
 * Diff rendering in pi's console style — the reason it is digestible there:
 * no background bars, color only the foreground of +/- lines, dim context
 * lines, and when one line becomes another, invert ONLY the changed words
 * (word-level diff, same jsdiff engine pi uses). Line numbers come from the
 * hunk headers so the eye can jump back into the file.
 */

interface Word {
  v: string;
  changed: boolean;
}

type Row =
  | { t: "file" | "hunk" | "note"; text: string }
  | { t: "ctx"; num: string; text: string }
  | { t: "del" | "add"; num: string; text?: string; words?: Word[] };

const expandTabs = (s: string) => s.replace(/\t/g, "   ");

function parse(text: string): Row[] {
  const lines = text.split("\n");
  const rows: Row[] = [];
  let oldNo = 0;
  let newNo = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const hunk = line.match(/^@@+ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNo = parseInt(hunk[1], 10);
      newNo = parseInt(hunk[2], 10);
      rows.push({ t: "hunk", text: line });
      i++;
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff ")) {
      rows.push({ t: "file", text: line });
      i++;
      continue;
    }
    if (line.startsWith("-")) {
      // collect the removed run, then the added run that follows it
      const removed: string[] = [];
      while (i < lines.length && lines[i].startsWith("-") && !lines[i].startsWith("---")) {
        removed.push(lines[i].slice(1));
        i++;
      }
      const added: string[] = [];
      while (i < lines.length && lines[i].startsWith("+") && !lines[i].startsWith("+++")) {
        added.push(lines[i].slice(1));
        i++;
      }
      if (removed.length === 1 && added.length === 1) {
        // single-line change: word-invert the difference, like pi
        const parts = diffWords(expandTabs(removed[0]), expandTabs(added[0]));
        const del: Word[] = [];
        const add: Word[] = [];
        for (const p of parts) {
          if (!p.value.trim()) {
            del.push({ v: p.value, changed: false });
            add.push({ v: p.value, changed: false });
            continue;
          }
          if (!p.added) del.push({ v: p.value, changed: true });
          if (!p.removed) add.push({ v: p.value, changed: true });
        }
        rows.push({ t: "del", num: String(oldNo++), words: del });
        rows.push({ t: "add", num: String(newNo++), words: add });
      } else {
        for (const r of removed) rows.push({ t: "del", num: String(oldNo++), text: expandTabs(r) });
        for (const a of added) rows.push({ t: "add", num: String(newNo++), text: expandTabs(a) });
      }
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ t: "add", num: String(newNo++), text: expandTabs(line.slice(1)) });
      i++;
      continue;
    }
    if (line.startsWith("\\")) {
      rows.push({ t: "note", text: line });
      i++;
      continue;
    }
    rows.push({ t: "ctx", num: String(newNo++), text: expandTabs(line.slice(1)) });
    i++;
  }
  return rows;
}

const GUT = "inline-block w-9 shrink-0 select-none text-right pr-2";

export function DiffView({ text, className = "" }: { text: string; className?: string }) {
  const rows = useMemo(() => parse(text), [text]);
  return (
    <div className={`mono overflow-auto text-[11px] leading-snug ${className}`}>
      {rows.map((r, i) => {
        switch (r.t) {
          case "file":
            return (
              <div key={i} className="truncate text-zinc-700 dark:text-zinc-300">
                {r.text}
              </div>
            );
          case "hunk":
            return (
              <div key={i} className="truncate bg-zinc-200/40 px-1 text-violet-600 dark:bg-zinc-800/60 dark:text-violet-400">
                {r.text}
              </div>
            );
          case "note":
            return (
              <div key={i} className="text-zinc-400 italic">
                {r.text}
              </div>
            );
          case "ctx":
            return (
              <div key={i} className="flex text-zinc-500 dark:text-zinc-500">
                <span className={GUT}>{r.num}</span>
                <span className="whitespace-pre-wrap">{r.text || " "}</span>
              </div>
            );
          default:
            return (
              <div
                key={i}
                className={
                  r.t === "add"
                    ? "flex text-emerald-700 dark:text-emerald-300"
                    : "flex text-red-700 dark:text-red-300"
                }
              >
                <span className={GUT}>{r.num}</span>
                <span className="whitespace-pre-wrap">
                  <span className="select-none">{r.t === "add" ? "+" : "-"} </span>
                  {r.words
                    ? r.words.map((w, j) =>
                        w.changed ? (
                          <span
                            key={j}
                            className={
                              r.t === "add"
                                ? "bg-emerald-300/60 dark:bg-emerald-500/40"
                                : "bg-red-300/60 dark:bg-red-500/40"
                            }
                          >
                            {w.v}
                          </span>
                        ) : (
                          <span key={j}>{w.v}</span>
                        ),
                      )
                    : r.text || " "}
                </span>
              </div>
            );
        }
      })}
    </div>
  );
}
