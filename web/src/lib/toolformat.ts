/*
 * Per-tool presentation. Pi's built-in tools (bash/read/edit/write/grep/find/ls)
 * mirror pi's own TUI renderers (core/tools/renderers). The harness tools of
 * this pi build (search_codebase, open_source, web_search, Agent, session/
 * memory tools, ...) get one-line titles from their primary argument. Any
 * other tool — including MCP tools — goes through a generic summarizer: the
 * raw JSON argument blob is never shown.
 */

const EXT_LANG: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript",
  rs: "rust", py: "python", sh: "bash", bash: "bash", zsh: "bash", json: "json",
  toml: "ini", yaml: "yaml", yml: "yaml", html: "xml", xml: "xml", css: "css",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", hh: "cpp", hpp: "cpp", go: "go",
  sql: "sql", md: "plaintext", txt: "plaintext", diff: "diff",
};

export function langForPath(path: string): string | undefined {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return EXT_LANG[ext];
}

export interface ToolPresentation {
  /** summary title, e.g. `$ cargo test` or `edit src/db.rs` */
  title: string;
  /** pre block above the body (shell command, arg summary lines) */
  cmd?: string;
  bodyKind: "text" | "code" | "diff";
  body: string;
  lang?: string;
  /** dim hint on the collapsed summary line */
  preview?: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const short = (v: unknown, n = 48): string => {
  const s = (str(v) ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

const countLines = (s: string): number => s.split("\n").filter(Boolean).length;

/* A card can reach the renderer with no arguments at all. Only the durable
 * chain row carries them (pi stores args on the assistant entry); a live
 * tool.end whose tool.start row was superseded before the browser refetched
 * has nothing left to merge. Print the tool name and say what is missing -
 * "$ ?" read as a broken tool call, not as missing data (regression: bug83). */
const NOARGS = "(args not stored)";

const lastLine = (s: string): string | undefined => {
  const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : undefined;
};

/* never print JSON: summarize one value for the args block */
function summarizeValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "string") {
    const flat = v.replace(/\n/g, "⏎ ");
    return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
  }
  if (Array.isArray(v)) {
    const head = v.slice(0, 4).map((x) => summarizeValue(x).replace(/\s+/g, " ")).join(", ");
    return `[${v.length}] ${head}${v.length > 4 ? ", …" : ""}`.slice(0, 160);
  }
  if (typeof v === "object") {
    const keys = Object.keys(v as object);
    return `{${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", …" : ""}}`;
  }
  return String(v);
}

export function summarizeArgs(a: Record<string, unknown>): string {
  return Object.entries(a)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k} = ${summarizeValue(v)}`)
    .join("\n");
}

function parseArgs(args: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(args);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // truncated-bytes rows from older bundles arrive as invalid JSON; the
    // raw head under the keys every summarizer reads beats an empty "?" card
    const head = args.slice(0, 240);
    return { command: head, path: head, pattern: head, text: head };
  }
}

function synthesizeEditDiff(path: string, edits: { oldText?: string; newText?: string }[]): string {
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  edits.forEach((e, i) => {
    out.push(`@@ edit ${i + 1} @@`);
    for (const l of (e.oldText ?? "").split("\n")) out.push(`-${l}`);
    for (const l of (e.newText ?? "").split("\n")) out.push(`+${l}`);
  });
  return out.join("\n");
}

/* harness tools whose title is just name + primary fields */
const TITLES: Record<string, (a: Record<string, unknown>) => string> = {
  search_codebase: (a) =>
    `search "${(Array.isArray(a.keywords) ? a.keywords : []).slice(0, 3).join(", ")}"${str(a.path) ? ` in ${short(a.path, 30)}` : ""}`,
  expand_symbol: (a) => `expand ${short(a.symbol_id, 60)}`,
  open_source: (a) => `open ${short(a.path, 50)}${a.line != null ? `:${a.line}` : ""}`,
  refresh_file: (a) => `reindex ${short(a.path, 50)}`,
  web_search: (a) =>
    Array.isArray(a.queries)
      ? `web search: ${a.queries.length} queries — ${short((a.queries as string[])[0], 36)}`
      : `web search ${short(a.query, 60)}`,
  source_check: (a) => `check claim: ${short(a.claim, 60)}`,
  fetch_content: (a) => `fetch ${short(a.url ?? (Array.isArray(a.urls) ? `${(a.urls as string[]).length} urls` : ""), 64)}`,
  get_search_content: (a) => `stored search ${short(a.responseId, 20)}`,
  session_search: (a) => `session search "${short(a.query, 50)}"`,
  knowledge_search: (a) => `knowledge search "${short(a.query, 50)}"`,
  memory_search: (a) => `memory search "${short(a.query, 50)}"`,
  kb_read: (a) => `kb read ${short(a.name, 50)}`,
  session_read: (a) => `read session ${short(a.session, 40)}`,
  session_list: () => "list sessions",
  memory_lessons: () => "list lessons",
  memory_stats: () => "memory stats",
  memory_remember: (a) => `remember ${short(a.key ?? a.value ?? a.rule, 50)}`,
  memory_forget: (a) => `forget ${short(a.key ?? a.id, 50)}`,
  context_info: () => "context info",
  compact_context: () => "compact context",
  web_enable: () => "enable web tools",
  Agent: (a) => `agent(${short(a.subagent_type ?? "general", 14)}): ${short(a.description, 40)}`,
  SubagentWorkflow: (a) => `workflow ${short(a.name ?? (a.script ? "(inline script)" : ""), 40)}`,
  get_subagent_result: (a) => `subagent result ${short(a.agent_id, 20)}`,
  steer_subagent: (a) => `steer ${short(a.agent_id, 20)}`,
  mcp: (a) => `mcp ${short(a.tool ?? a.action ?? a.search ?? "", 40)}`.trim(),
};

/* one-arg picks for tools not in the table (covers MCP tool names, future tools) */
const PRIMARY_KEYS = ["query", "description", "pattern", "command", "path", "url", "claim", "symbol_id", "key", "name", "file_path", "agent_id", "session_id", "server"];

/* pi tool results arrive as content-block JSON ({content:[{type:"text",...}]}
 * or a bare block array). Strip the envelope so expanded tools show real
 * command output; anything that is not an envelope is passed through as-is. */
export function unwrapToolOutput(s: string): string {
  const t = (s ?? "").trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return s;
  let o: unknown;
  try {
    o = JSON.parse(t);
  } catch {
    return s;
  }
  const blocksText = (v: unknown): string | null => {
    if (!Array.isArray(v)) return null;
    const parts = (v as Record<string, unknown>[])
      .filter((b) => b && typeof b === "object" && typeof b.text === "string")
      .map((b) => b.text as string);
    return parts.length ? parts.join("\n") : null;
  };
  if (Array.isArray(o)) {
    const x = blocksText(o);
    if (x !== null) return x;
    return s;
  }
  if (o && typeof o === "object") {
    const rec = o as Record<string, unknown>;
    const x = blocksText(rec.content);
    if (x !== null) return x;
    if (typeof rec.text === "string") return rec.text;
    for (const k of ["output", "result"]) {
      const v = rec[k];
      if (typeof v === "string") return unwrapToolOutput(v);
      const y = blocksText(v);
      if (y !== null) return y;
    }
  }
  return s;
}

export function presentTool(name: string, args: string, outputRaw: string): ToolPresentation {
  const output = unwrapToolOutput(outputRaw);
  const a = parseArgs(args);
  const textFallback: ToolPresentation = {
    title: name || "tool",
    bodyKind: "text",
    body: output,
    cmd: a ? summarizeArgs(a) : args || undefined,
  };

  switch (name) {
    case "bash": {
      const command = str(a?.command);
      const timeout = typeof a?.timeout === "number" ? ` (timeout ${a.timeout}s)` : "";
      return {
        title: command ? `$ ${command}` : `bash ${NOARGS}`,
        cmd: command ? `$ ${command}${timeout}` : undefined,
        bodyKind: "text",
        body: output,
        preview: lastLine(output),
      };
    }
    case "read": {
      const path = str(a?.path) ?? str(a?.file_path);
      const range =
        typeof a?.offset === "number"
          ? ` (from line ${a.offset}${typeof a.limit === "number" ? `, ${a.limit} lines` : ""})`
          : "";
      return {
        title: path ? `read ${path}${range}` : `read ${NOARGS}`,
        bodyKind: "text",
        body: output,
        preview: output ? `${output.split("\n").length} lines` : undefined,
      };
    }
    case "edit": {
      const path = str(a?.path) ?? str(a?.file_path);
      const edits = Array.isArray(a?.edits) ? (a.edits as { oldText?: string; newText?: string }[]) : [];
      const removed = edits.reduce((n, e) => n + countLines(e.oldText ?? ""), 0);
      const added = edits.reduce((n, e) => n + countLines(e.newText ?? ""), 0);
      return {
        title: path ? `edit ${path}` : `edit ${NOARGS}`,
        bodyKind: "diff",
        body: synthesizeEditDiff(path ?? "?", edits),
        preview: `${edits.length} edit${edits.length === 1 ? "" : "s"} · −${removed} +${added}`,
      };
    }
    case "write": {
      const path = str(a?.path);
      const content = str(a?.content) ?? "";
      return {
        title: path ? `write ${path}` : `write ${NOARGS}`,
        bodyKind: "code",
        body: content || output,
        lang: path ? langForPath(path) : undefined,
        preview: `${countLines(content)} lines`,
      };
    }
    case "grep": {
      const gpath = str(a?.path);
      const where = gpath ? ` in ${gpath}` : "";
      const globv = str(a?.glob);
      const glob = globv ? ` (${globv})` : "";
      return {
        title: str(a?.pattern) ? `grep ${str(a?.pattern)}${where}${glob}` : `grep ${NOARGS}`,
        bodyKind: "text",
        body: output,
        preview: output ? `${output.split("\n").filter(Boolean).length} matches` : "no matches",
      };
    }
    case "find": {
      const fpath = str(a?.path);
      const where = fpath ? ` in ${fpath}` : "";
      return {
        title: str(a?.pattern) ? `find ${str(a?.pattern)}${where}` : `find ${NOARGS}`,
        bodyKind: "text",
        body: output,
        preview: output ? `${output.split("\n").filter(Boolean).length} files` : "no matches",
      };
    }
    case "ls": {
      return {
        title: `ls ${str(a?.path) ?? "."}`,
        bodyKind: "text",
        body: output,
        preview: output ? `${output.split("\n").filter(Boolean).length} entries` : undefined,
      };
    }
  }

  const titled = TITLES[name];
  if (titled && a) {
    const bodyLang = name === "open_source" ? langForPath(str(a.path) ?? "") : undefined;
    return {
      title: titled(a),
      bodyKind: bodyLang ? "code" : "text",
      body: output,
      lang: bodyLang,
      preview: lastLine(output),
    };
  }

  // unknown tool (MCP, extensions, future harness tools): human title from the
  // most descriptive argument, summarized args — never a JSON blob
  const primary =
    PRIMARY_KEYS.map((k) => str(a?.[k])).find((v) => v) ??
    (Array.isArray(a?.[PRIMARY_KEYS[0]]) ? `${(a?.[PRIMARY_KEYS[0]] as unknown[]).length} items` : undefined);
  return {
    ...textFallback,
    title: primary ? `${name}: ${short(primary, 56)}` : textFallback.title,
    preview: lastLine(output),
  };
}

/* --- subagent progress (pi's Agent tool streams a full state blob per tick,
 * both as tool.update text and as the final tool result) --- */
export interface AgentProgress {
  title: string;
  cmd: string;
  preview: string;
  body: string;
  status: string;
}

const fmtDur = (ms: unknown): string => {
  if (typeof ms !== "number") return "";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
};

export function presentAgentProgress(blob: string | undefined | null): AgentProgress | null {
  if (!blob || !blob.trimStart().startsWith("{")) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(blob) as Record<string, unknown>;
  } catch {
    return null;
  }
  const d = o.details as Record<string, unknown> | undefined;
  if (!d || typeof d.subagentType !== "string") return null;
  const name = String(d.displayName ?? d.subagentType);
  const desc = typeof d.description === "string" ? d.description : "";
  const parts: string[] = [];
  if (typeof d.toolUses === "number") parts.push(`${d.toolUses} tools`);
  if (typeof d.turnCount === "number" && typeof d.maxTurns === "number")
    parts.push(`turn ${d.turnCount}/${d.maxTurns}`);
  if (typeof d.tokens === "string") parts.push(d.tokens);
  const dur = fmtDur(d.durationMs);
  if (dur) parts.push(dur);
  const activity = typeof d.activity === "string" ? d.activity.replace(/\.{2,}$/, "") : "";
  const status = String(d.status ?? "");
  const tags = Array.isArray(d.tags) ? (d.tags as unknown[]).map(String) : [];
  const content = Array.isArray(o.content)
    ? (o.content as { type?: string; text?: string }[])
        .filter((b) => b?.type === "text" && b.text)
        .map((b) => b.text as string)
        .join("\n")
    : "";
  return {
    title: `agent ${name}${desc ? `: ${desc}` : ""}`,
    cmd: `${d.subagentType}${typeof d.modelName === "string" ? ` · ${d.modelName}` : ""}${tags.length ? ` · ${tags.join(", ")}` : ""}`,
    preview: `${parts.join(" · ")}${parts.length && activity ? " · " : ""}${activity || status}`,
    body: content,
    status,
  };
}
