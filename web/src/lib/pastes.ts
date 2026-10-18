/**
 * Paste blocks, after pi's terminal `[Paste #N +X lines]`: a big paste
 * collapses to one compact token you can delete with a backspace, and the
 * stashed original is restored on send. A textarea cannot hold real
 * objects, so the token IS the object - a fixed, unique pattern that
 * expandPastes() recognizes. Anything the user edits into a token stops
 * matching and stays literal, which is the honest failure: what you see
 * is what the agent gets.
 */

export interface PasteStore {
  next: number;
  stash: Map<string, string>;
}

export function createPasteStore(): PasteStore {
  return { next: 1, stash: new Map() };
}

/** pi blocks multi-line pastes; short one-liners paste as text */
export function shouldBlockPaste(text: string): boolean {
  return text.split("\n").length > 4 || text.length > 500;
}

const TOKEN_RE = /\[paste#\d+ \d+ lines? [\d.]+(?:B|KB)\]/g;

export function pasteToken(store: PasteStore, text: string): string {
  const lines = text.split("\n").length;
  const size = text.length < 1024 ? `${text.length}B` : `${(text.length / 1024).toFixed(1)}KB`;
  const token = `[paste#${store.next} ${lines} line${lines === 1 ? "" : "s"} ${size}]`;
  store.next += 1;
  store.stash.set(token, text);
  return token;
}

/** restore stashed originals; tokens the user mangled pass through as-is */
export function expandPastes(text: string, store: PasteStore): string {
  return text.replace(TOKEN_RE, (m) => store.stash.get(m) ?? m);
}

/**
 * Whole-token deletion, like pi's paste markers behave as units. Returns the
 * token span to remove when the caret sits exactly at a token edge with no
 * selection (Backspace at the end, Delete at the start), else null. A token
 * is one backspace, not one keystroke per character.
 */
export function wholeTokenDeletion(
  text: string,
  start: number,
  end: number,
  key: "Backspace" | "Delete",
): { from: number; to: number } | null {
  if (start !== end) return null;
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(text))) {
    const from = m.index;
    const to = from + m[0].length;
    if ((key === "Backspace" && start === to) || (key === "Delete" && start === from))
      return { from, to };
  }
  return null;
}

/** every intact token in the text with its span, for hit-testing */
export function tokenRanges(text: string): Array<{ token: string; from: number; to: number }> {
  const out: Array<{ token: string; from: number; to: number }> = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(text))) out.push({ token: m[0], from: m.index, to: m.index + m[0].length });
  return out;
}

export function hasPasteTokens(text: string): boolean {
  TOKEN_RE.lastIndex = 0;
  return TOKEN_RE.test(text);
}
