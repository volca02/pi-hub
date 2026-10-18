import type { JSX } from "react";
import { CopyButton } from "./ui";
import { useMemo } from "react";
import type { Block, Inline, ListItem } from "../lib/markdown";
import { parseMarkdown } from "../lib/markdown";
import { highlight, looksLikeDiff } from "../lib/hl";
import { DiffView } from "./DiffView";

/**
 * AST -> React. The only markup generated anywhere is highlight.js output,
 * which HTML-escapes the source code before adding token spans - user/agent
 * text can never inject markup through this path. Monospace by design (the
 * `.md` rules in index.css) - hub transcripts are engineering output; code
 * alignment matters.
 */

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const html = useMemo(() => highlight(code, lang), [code, lang]);
  /* sits ABOVE the block, never over it: overlay positions collide with
     wrapped code lines no matter the padding */
  const copy = (
    <div className="flex h-5 justify-end opacity-100 md:opacity-0 md:group-hover:opacity-100">
      <CopyButton text={code} />
    </div>
  );
  if (lang === "diff" || looksLikeDiff(code)) {
    return (
      <div className="group">
        {copy}
        <DiffView
          text={code}
          className="my-1.5 rounded border border-zinc-200 p-2 dark:border-zinc-800"
        />
      </div>
    );
  }
  return (
    <div className="group">
      {copy}
      <pre className="my-1.5 rounded border border-zinc-200 bg-zinc-100 p-2 text-[12px] leading-snug dark:border-zinc-800 dark:bg-zinc-950/80">
        {html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}
        {lang ? <span className="meta float-right">{lang}</span> : null}
      </pre>
    </div>
  );
}

function inlineNodes(nodes: Inline[], key: string): JSX.Element[] {
  return nodes.map((n, i) => {
    const k = `${key}-${i}`;
    switch (n.t) {
      case "text":
        return <span key={k}>{n.v}</span>;
      case "code":
        return (
          <code key={k} className="rounded bg-zinc-200/80 px-1 py-px text-[0.92em] dark:bg-zinc-800">
            {n.v}
          </code>
        );
      case "strong":
        return (
          <strong key={k} className="font-bold">
            {inlineNodes(n.c, k)}
          </strong>
        );
      case "em":
        return (
          <em key={k} className="italic">
            {inlineNodes(n.c, k)}
          </em>
        );
      case "del":
        return (
          <del key={k} className="line-through opacity-70">
            {inlineNodes(n.c, k)}
          </del>
        );
      case "link":
        return (
          <a
            key={k}
            href={n.href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="break-all text-sky-600 underline decoration-sky-600/40 hover:decoration-sky-600 dark:text-sky-400"
          >
            {inlineNodes(n.c, k)}
          </a>
        );
    }
  });
}

const HEADING_CLASS: Record<number, string> = {
  1: "text-[15px] font-bold",
  2: "text-[14px] font-bold",
  3: "text-[13px] font-bold",
  4: "text-[12.5px] font-semibold",
  5: "text-[12px] font-semibold",
  6: "text-[12px] font-semibold opacity-80",
};

function List({ node, k }: { node: Extract<Block, { t: "list" }>; k: string }) {
  return (
    <ul key={k} className="my-1 space-y-0.5 pl-4">
      {node.items.map((item, i) => (
        <ListItemView key={`${k}i${i}`} item={item} ordered={node.ordered} num={node.start + i} depth={0} k={`${k}i${i}`} />
      ))}
    </ul>
  );
}

function ListItemView({
  item,
  ordered,
  num,
  depth,
  k,
}: {
  item: ListItem;
  ordered: boolean;
  num: number;
  depth: number;
  k: string;
}) {
  // First paragraph renders inline; deeper blocks (nested lists, code) stack.
  const first = item.blocks[0];
  const rest = item.blocks.slice(1);
  const marker =
    item.task !== null
      ? item.task
        ? "☑"
        : "☐"
      : ordered
        ? `${num}.`
        : depth % 2 === 1
          ? "◦"
          : "•";
  return (
    <li className="leading-relaxed">
      <span className="mr-1.5 select-none text-zinc-400 dark:text-zinc-500">{marker}</span>
      {first && first.t === "para" ? inlineNodes(first.c, k) : first ? <span>{renderBlocks(item.blocks, k)}</span> : null}
      {first && first.t === "para" && rest.length > 0 ? renderBlocks(rest, `${k}r`) : null}
    </li>
  );
}

function renderBlocks(blocks: Block[], key: string): JSX.Element[] {
  return blocks.map((b, i) => {
    const k = `${key}b${i}`;
    switch (b.t) {
      case "heading":
        return (
          <div key={k} className={`mb-1 mt-2 ${HEADING_CLASS[b.level] ?? HEADING_CLASS[6]}`}>
            {inlineNodes(b.c, k)}
          </div>
        );
      case "para":
        return (
          <p key={k} className="md-para my-0.5">
            {inlineNodes(b.c, k)}
          </p>
        );
      case "code":
        return <CodeBlock key={k} code={b.v} lang={b.lang ?? undefined} />;
      case "hr":
        return <hr key={k} className="my-2 border-zinc-200 dark:border-zinc-800" />;
      case "quote":
        return (
          <blockquote
            key={k}
            className="my-1.5 border-l-2 border-zinc-300 pl-2.5 text-zinc-600 dark:border-zinc-700 dark:text-zinc-400"
          >
            {renderBlocks(b.blocks, k)}
          </blockquote>
        );
      case "list":
        return <List key={k} node={b} k={k} />;
      case "table":
        return (
          <div key={k} className="my-1.5 overflow-x-auto">
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr>
                  {b.header.map((cell, ci) => (
                    <th
                      key={`${k}h${ci}`}
                      className="border border-zinc-300 px-1.5 py-1 text-left font-semibold dark:border-zinc-700"
                      style={b.align[ci] ? { textAlign: b.align[ci] as "left" | "center" | "right" } : undefined}
                    >
                      {inlineNodes(cell, `${k}h${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, ri) => (
                  <tr key={`${k}r${ri}`}>
                    {row.map((cell, ci) => (
                      <td
                        key={`${k}r${ri}c${ci}`}
                        className="border border-zinc-200 px-1.5 py-0.5 align-top dark:border-zinc-800"
                        style={b.align[ci] ? { textAlign: b.align[ci] as "left" | "center" | "right" } : undefined}
                      >
                        {inlineNodes(cell, `${k}r${ri}c${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

export function Markdown({ text }: { text: string }) {
  return <div className="md">{renderBlocks(parseMarkdown(text), "m")}</div>;
}
