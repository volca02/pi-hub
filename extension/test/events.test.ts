import { expect, test } from "bun:test";
import { capArgsJson } from "../src/events.ts";


test("capArgsJson keeps oversized args as valid JSON", () => {
  const big = JSON.stringify({ command: "cd /x && python3 - << 'EOF'\n" + "print(1)\n".repeat(2000), timeout: 30 });
  const capped = capArgsJson(big, 4096);
  expect(capped.length).toBeLessThanOrEqual(4096);
  const parsed = JSON.parse(capped) as { command: string; timeout: number };
  expect(parsed.command.startsWith("cd /x && python3")).toBe(true);
  expect(parsed.command.endsWith("[truncated]")).toBe(true);
  expect(parsed.timeout).toBe(30);
  // small args pass through untouched, valid args with huge blobs shrink to fit
  expect(capArgsJson('{"a":1}', 4096)).toBe('{"a":1}');
  const many = JSON.stringify({ a: "x".repeat(3000), b: "y".repeat(3000), c: "z".repeat(3000) });
  expect((JSON.parse(capArgsJson(many, 200)) as Record<string, string>).a.length).toBeLessThan(100);
  // invalid input still degrades, but never throws
  expect(capArgsJson("{oops", 4)).toBe("{oop");
});
