import { expect, test } from "bun:test";
import { capArgsJson, registerEventHandlers, ToolArgsLedger } from "../src/events.ts";
import { Lifecycle } from "../src/lifecycle.ts";
import { StatusStore } from "../src/status.ts";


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

/* regression: bug83 - pi fires tool_execution_update BEFORE tool_execution_start
 * for most tools (517 of 755 hub tool calls), so a tool.end that carries only
 * output left every second card anonymous: "$ ?". The end frame now carries the
 * args the start frame was built with. */
test("bug83_tool_end_carries_its_own_args", () => {
  const handlers = new Map<string, (e: any, c: any) => void>();
  const pi = {
    on: (name: string, h: any) => {
      handlers.set(name, h);
      return () => {};
    },
    registerCommand: () => {},
    events: {},
  } as any;
  const lc = new Lifecycle({ status: new StatusStore(0), piVersion: "1.0.3", now: () => 0 });
  registerEventHandlers(pi, lc);
  const ctx = {
    ui: { setStatus: () => {}, notify: () => {} },
    sessionManager: {
      getCwd: () => "/tmp",
      getSessionId: () => "sess_args",
      getSessionFile: () => "/tmp/s.jsonl",
      getBranch: () => [],
    },
    isIdle: () => true,
  } as any;

  // pi's real order for a fast tool: update, start, end
  handlers.get("tool_execution_update")!({ toolCallId: "tc1", toolName: "bash", partialResult: "running" }, ctx);
  handlers.get("tool_execution_start")!({ toolCallId: "tc1", toolName: "bash", args: { command: "ls -l" } }, ctx);
  handlers.get("tool_execution_end")!(
    { toolCallId: "tc1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "file1" }] } },
    ctx,
  );

  const kinds = () => lc.outbox.snapshot().events.filter((e) => e.kind.startsWith("tool."));
  const start = kinds().find((e) => e.kind === "tool.start");
  const end = kinds().find((e) => e.kind === "tool.end");
  expect(JSON.parse(String(start?.payload?.args)).command).toBe("ls -l");
  expect(JSON.parse(String(end?.payload?.args)).command).toBe("ls -l"); // the frame that matters
  expect(end?.payload?.output).toBe("file1");

  // the ledger forgets finished calls: a long-lived session cannot grow it
  handlers.get("tool_execution_end")!(
    { toolCallId: "tc9", toolName: "bash", isError: false, result: { content: [] } },
    ctx,
  );
  const last = kinds().filter((e) => e.kind === "tool.end").slice(-1)[0];
  expect(last?.payload?.args).toBeUndefined(); // unknown call: no args invented
});

test("bug83_tool_args_ledger_is_bounded", () => {
  const led = new ToolArgsLedger(3);
  led.remember("a", "{}");
  led.remember("b", "{}");
  led.remember("c", "{}");
  led.remember("d", '{"command":"d"}'); // evicts the oldest, "a"
  expect(led.size).toBe(3);
  expect(led.get("a")).toBeUndefined();
  expect(led.get("d")).toBe('{"command":"d"}');
  led.forget("d");
  expect(led.get("d")).toBeUndefined();
  led.remember("", "{}"); // an id-less call is not worth remembering
  expect(led.size).toBe(2);
});
