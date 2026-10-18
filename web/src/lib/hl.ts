import hljs from "highlight.js/lib/core";
/* Hand-curated set: what agent transcripts actually contain. The "common"
   bundle (~40 languages) was ~55% of the syntax payload for languages no
   pi session ever pastes; auto-detect now scores only these. */
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import makefile from "highlight.js/lib/languages/makefile";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("makefile", makefile);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
// toml is an alias inside the ini grammar; register both keys
hljs.registerLanguage("toml", ini);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

/* Returns HTML with hljs-* token classes, or null when highlighting should
   not be attempted. Unknown fences fall through to plain text. */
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
