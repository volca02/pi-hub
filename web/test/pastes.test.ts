
/* ---- paste blocks ---- */
import { expect, test } from "bun:test";
import {
  createPasteStore,
  expandPastes,
  hasPasteTokens,
  pasteToken,
  shouldBlockPaste,
  wholeTokenDeletion,
} from "../src/lib/pastes";

test("big pastes block, small ones do not", () => {
  expect(shouldBlockPaste("hello")).toBe(false);
  expect(shouldBlockPaste("a\nb\nc\nd")).toBe(false);
  expect(shouldBlockPaste("a\nb\nc\nd\ne")).toBe(true);
  expect(shouldBlockPaste("x".repeat(501))).toBe(true);
});

test("paste tokens expand on send and survive untouched round-trips", () => {
  const store = createPasteStore();
  const body = "code\n".repeat(40);
  const token = pasteToken(store, body);
  expect(token).toMatch(/^\[paste#1 41 lines \d+(?:B|KB)\]$/);
  expect(hasPasteTokens(`look: ${token} done`)).toBe(true);
  expect(expandPastes(`look: ${token} done`, store)).toBe(`look: ${body} done`);
  // second paste gets its own number; edited tokens stay literal
  const second = pasteToken(store, "y".repeat(600));
  expect(second.startsWith("[paste#2 ")).toBe(true);
  // a token the user edited stops matching and passes through untouched,
  // while intact tokens next to it still expand
  const mangled = token.slice(0, 5) + "?";
  const mixed = `${mangled} then ${second}`;
  const out = expandPastes(mixed, store);
  expect(out).toContain(mangled);
  expect(out).toContain("yyyy");
});

test("a paste token deletes as a whole object", () => {
  const store = createPasteStore();
  const token = pasteToken(store, "a\nb\nc\nd\ne");
  const text = `intro ${token} tail`;
  const at = text.indexOf(token);
  expect(wholeTokenDeletion(text, at + token.length, at + token.length, "Backspace")).toEqual({
    from: at,
    to: at + token.length,
  });
  expect(wholeTokenDeletion(text, at, at, "Delete")).toEqual({ from: at, to: at + token.length });
  expect(wholeTokenDeletion(text, at + 3, at + 3, "Backspace")).toBeNull();
  expect(wholeTokenDeletion(text, at, at, "Backspace")).toBeNull();
  expect(wholeTokenDeletion(text, at, at + 1, "Backspace")).toBeNull();
});
