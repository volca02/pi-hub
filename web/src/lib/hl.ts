import hljs from "highlight.js/lib/common";

/* highlight.js "common" subset: ~40 frequent languages, no per-language
   loading machinery. Returns HTML with hljs-* token classes, or null when
   highlighting should not be attempted. */
export function highlight(code: string, lang?: string): string | null {
  if (!code) return null;
  try {
    if (lang && lang !== "diff" && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    }
    if (!lang && code.length <= 8000) {
      const r = hljs.highlightAuto(code);
      // auto-detection on short shell-ish blobs produces noise; keep it plain
      if (r.relevance >= 6) return r.value;
    }
  } catch {
    /* plain fallback below */
  }
  return null;
}

/* unified-diff sniff: header or hunk lines within the first rows */
export function looksLikeDiff(text: string): boolean {
  const head = text.split("\n", 25);
  let hunks = 0;
  let marks = 0;
  for (const l of head) {
    if (/^@@+ -\d+/.test(l) || l.startsWith("@@ ")) hunks++;
    if (l.startsWith("+++") || l.startsWith("---")) marks++;
    if (l.startsWith("diff --git")) return true;
  }
  return hunks >= 1 && marks >= 1;
}
