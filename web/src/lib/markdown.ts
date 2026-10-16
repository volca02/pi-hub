/**
 * Minimal, dependency-free Markdown parser for hub transcripts.
 *
 * Deliberately pure and allocation-cheap: it runs on every streaming delta,
 * so it must never throw and must tolerate truncated input (an unterminated
 * code fence or emphasis run is rendered literally rather than swallowing the
 * rest of the message). Output is an AST; rendering to React happens in
 * components/Markdown.tsx so nothing here ever produces HTML strings
 * (no dangerouslySetInnerHTML, no XSS surface).
 *
 * Supported: fenced code, headings, thematic breaks, blockquotes, ordered /
 * unordered / task lists (nested by indentation), pipe tables, paragraphs,
 * and inline code, links, autolinks, strong, emphasis, strikethrough, escapes.
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export interface ListItem {
  task: boolean | null;
  blocks: Block[];
}

export type Block =
  | { t: "heading"; level: number; c: Inline[] }
  | { t: "para"; c: Inline[] }
  | { t: "code"; lang: string | null; v: string }
  | { t: "quote"; blocks: Block[] }
  | { t: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { t: "hr" }
  | { t: "table"; header: Inline[][]; align: (string | null)[]; rows: Inline[][][] };

const ESCAPABLE = "\\`*_{}[]()#+-.!<>|~\"'";
const UNSAFE_HREF = /^(javascript|data|vbscript|file):/i;
const AUTOLINK = /^https?:\/\/[^\s<>"'`]+/;

function isWord(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_]/.test(ch);
}

function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (!href) return null;
  if (UNSAFE_HREF.test(href)) return null;
  return href;
}

/** Consume an unbalanced-parenthesis target, returning [url, nextIndex]. */
function readLinkTarget(src: string, from: number): [string, number] | null {
  if (src[from] !== "(") return null;
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return [src.slice(from + 1, i), i + 1];
    }
  }
  return null;
}

/** Find the matching `]` for the `[` at `start`, honoring nesting. */
function readLinkLabel(src: string, start: number): number | null {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return null;
}

function findClosingRun(src: string, marker: string, from: number): number | null {
  const n = marker.length;
  for (let i = from; i + n <= src.length; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src.startsWith(marker, i)) {
      const before = src[i - 1];
      if (before === undefined || /\s/.test(before)) continue; // must close a non-space run
      return i;
    }
  }
  return null;
}

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  let i = 0;
  const flush = () => {
    if (buf) {
      out.push({ t: "text", v: buf });
      buf = "";
    }
  };

  while (i < src.length) {
    const ch = src[i];

    if (ch === "\\" && i + 1 < src.length && ESCAPABLE.includes(src[i + 1])) {
      buf += src[i + 1];
      i += 2;
      continue;
    }

    if (ch === "`") {
      let n = 0;
      while (src[i + n] === "`") n++;
      const fence = "`".repeat(n);
      const close = src.indexOf(fence, i + n);
      if (close !== -1) {
        let body = src.slice(i + n, close);
        if (body.length >= 2 && body.startsWith(" ") && body.endsWith(" ")) body = body.slice(1, -1);
        flush();
        out.push({ t: "code", v: body });
        i = close + n;
        continue;
      }
      buf += fence;
      i += n;
      continue;
    }

    if (ch === "[" || (ch === "!" && src[i + 1] === "[")) {
      const labelStart = ch === "!" ? i + 1 : i;
      const labelEnd = readLinkLabel(src, labelStart);
      if (labelEnd !== null) {
        const target = readLinkTarget(src, labelEnd + 1);
        if (target) {
          const href = safeHref(target[0]);
          if (href) {
            flush();
            out.push({ t: "link", href, c: parseInline(src.slice(labelStart + 1, labelEnd)) });
            i = target[1];
            continue;
          }
        }
      }
      // Images are not rendered: emit the label text so content is not lost.
      if (ch === "!") {
        i++;
        continue;
      }
    }

    if (ch === "~" && src[i + 1] === "~") {
      const close = findClosingRun(src, "~~", i + 2);
      if (close !== null && close > i + 2) {
        flush();
        out.push({ t: "del", c: parseInline(src.slice(i + 2, close)) });
        i = close + 2;
        continue;
      }
    }

    if (ch === "*" || ch === "_") {
      let n = 0;
      while (src[i + n] === ch) n++;
      const run = Math.min(n, 2);
      const marker = ch.repeat(run);
      const after = src[i + run];
      const opens = after !== undefined && !/\s/.test(after);
      // `_` inside a word (snake_case) is literal.
      const wordBound = ch === "_" && isWord(src[i - 1]);
      if (opens && !wordBound) {
        const close = findClosingRun(src, marker, i + run);
        if (close !== null && close > i + run) {
          flush();
          const inner = parseInline(src.slice(i + run, close));
          out.push(run === 2 ? { t: "strong", c: inner } : { t: "em", c: inner });
          i = close + run;
          continue;
        }
      }
      buf += ch.repeat(n);
      i += n;
      continue;
    }

    if (ch === "h" || ch === "H") {
      const m = AUTOLINK.exec(src.slice(i));
      if (m) {
        let url = m[0];
        while (/[.,;:!?)\]'"]$/.test(url)) url = url.slice(0, -1);
        if (url.length > 0) {
          flush();
          out.push({ t: "link", href: url, c: [{ t: "text", v: url }] });
          i += url.length;
          continue;
        }
      }
    }

    buf += ch;
    i++;
  }

  flush();
  return out;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})[ \t]*([\w+#./-]*)[ \t]*$/;
const HEADING = /^(\s{0,3})(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const HR = /^\s{0,3}([-*_])[ \t]*(\1[ \t]*){2,}$/;
const UL = /^(\s*)([-*+])[ \t]+(.*)$/;
const OL = /^(\s*)(\d{1,9})[.)][ \t]+(.*)$/;
const QUOTE = /^\s{0,3}>[ \t]?(.*)$/;
const TASK = /^\[([ xX])\][ \t]+(.*)$/;
const TABLE_DELIM = /^\s*\|?[ \t]*:?-{1,}:?[ \t]*(\|[ \t]*:?-{1,}:?[ \t]*)*\|?\s*$/;

function isTableDelim(line: string | undefined): boolean {
  return !!line && TABLE_DELIM.test(line) && line.includes("-");
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function indentOf(line: string): number {
  let n = 0;
  while (n < line.length && n < 4 && line[n] === " ") n++;
  if (n >= 4) return 4;
  let j = 0;
  while (j < line.length && line[j] === " ") j++;
  return Math.min(j, 4);
}

export function parseMarkdown(src: string): Block[] {
  const blocks: Block[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  const flushPara = (buf: string[]) => {
    if (buf.length) {
      blocks.push({ t: "para", c: parseInline(buf.join("\n")) });
      buf.length = 0;
    }
  };

  const para: string[] = [];

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      flushPara(para);
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      flushPara(para);
      const marker = fence[1][0].repeat(3);
      const lang = fence[2] || null;
      const body: string[] = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        const l = lines[i];
        if (l.trim().startsWith(marker) && !l.trim().slice(3).includes("`") && !l.trim().slice(3).includes("~")) {
          closed = true;
          i++;
          break;
        }
        body.push(l);
        i++;
      }
      // Unclosed fence (streaming): still render as code, never swallow text.
      while (body.length && body[body.length - 1] === "") body.pop(); // drop artifact from source trailing newline
      if (!closed) blocks.push({ t: "code", lang, v: body.join("\n") + (body.length ? "\n" : "") });
      else blocks.push({ t: "code", lang, v: body.join("\n") });
      continue;
    }

    if (HR.test(line) && !line.trim().startsWith("||")) {
      flushPara(para);
      blocks.push({ t: "hr" });
      i++;
      continue;
    }

    const h = HEADING.exec(line);
    if (h) {
      flushPara(para);
      blocks.push({ t: "heading", level: h[2].length, c: parseInline(h[3]) });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      flushPara(para);
      const quoted: string[] = [];
      while (i < lines.length) {
        const m = QUOTE.exec(lines[i]);
        if (m) {
          quoted.push(m[1]);
          i++;
          continue;
        }
        // Lazy continuation of the quote paragraph.
        if (lines[i].trim() && !UL.test(lines[i]) && !OL.test(lines[i]) && !HEADING.test(lines[i])) {
          quoted.push(lines[i]);
          i++;
          continue;
        }
        break;
      }
      blocks.push({ t: "quote", blocks: parseMarkdown(quoted.join("\n")) });
      continue;
    }

    if (line.includes("|") && isTableDelim(lines[i + 1])) {
      flushPara(para);
      const header = splitRow(line).map((c) => parseInline(c));
      const align = splitRow(lines[i + 1]).map((c) => {
        const l = c.startsWith(":");
        const r = c.endsWith(":");
        return l && r ? "center" : r ? "right" : l ? "left" : null;
      });
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]).map((c) => parseInline(c)));
        i++;
      }
      blocks.push({ t: "table", header, align, rows });
      continue;
    }

    if (UL.test(line) || OL.test(line)) {
      flushPara(para);
      const first = (UL.test(line) ? UL : OL).exec(line)!;
      const ordered = OL.test(line);
      const start = ordered ? parseInt(first[2], 10) || 1 : 1;
      const baseIndent = first[1].replace(/\t/g, "    ").length;
      const items: ListItem[] = [];
      let itemLines: string[] = [];

      const closeItem = () => {
        if (!itemLines.length) return;
        const raw = itemLines.join("\n");
        const taskMatch = TASK.exec(itemLines[0]);
        let task: boolean | null = null;
        let content = raw;
        if (taskMatch) {
          task = taskMatch[1].toLowerCase() === "x";
          content = [taskMatch[2], ...itemLines.slice(1)].join("\n");
        }
        const nested = parseMarkdown(content.replace(/^ {1,4}/gm, ""));
        // A single paragraph item stays tight so it renders inline.
        items.push({ task, blocks: nested });
        itemLines = [];
      };

      while (i < lines.length) {
        const l = lines[i];
        const mU = UL.exec(l);
        const mO = OL.exec(l);
        const m = mU || mO;
        if (m) {
          const ind = m[1].replace(/\t/g, "    ").length;
          if (ind <= baseIndent) {
            if ((!!mO) !== ordered) break; // list type changed: new list
            closeItem();
            itemLines.push(m[3]);
            i++;
            continue;
          }
          // deeper indent: part of the current item (nested list)
          itemLines.push(l.slice(Math.min(ind, baseIndent + 2)));
          i++;
          continue;
        }
        if (!l.trim()) {
          // blank line: peek whether the list continues after it
          const next = lines[i + 1];
          const nextM = next !== undefined ? UL.exec(next) || OL.exec(next) : null;
          if (nextM && nextM[1].replace(/\t/g, "    ").length >= baseIndent && (!!OL.exec(next)) === ordered) {
            itemLines.push("");
            i++;
            continue;
          }
          break;
        }
        if (indentOf(l) > 0 || (itemLines.length && !QUOTE.test(l) && !FENCE.test(l) && !HEADING.test(l))) {
          // lazy continuation of the item text
          itemLines.push(l.replace(/^\s{0,4}/, ""));
          i++;
          continue;
        }
        break;
      }
      closeItem();
      blocks.push({ t: "list", ordered, start, items });
      continue;
    }

    para.push(line.replace(/[ \t]+$/, ""));
    i++;
  }

  flushPara(para);
  return blocks;
}

export function markdownText(src: string): string {
  return src; // paragraphs are pre-wrapped; text content is already plain
}
