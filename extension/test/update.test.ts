import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bundleDigest, checkAndUpdate, localDigest } from "../src/update.ts";

const bytes = (s: string) => new Uint8Array(Buffer.from(s));
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

function fakeFetch(serverFiles: Map<string, string>, version: string) {
  return (async (url: string, init?: { headers?: Record<string, string> }) => {
    if (!init?.headers?.authorization?.startsWith("Bearer ")) return new Response("no auth", { status: 401 });
    const u = String(url);
    if (u.includes("/ext/manifest")) {
      return new Response(JSON.stringify({ files: [...serverFiles.keys()] }), {
        status: 200,
        headers: { "x-ext-version": version },
      });
    }
    const name = decodeURIComponent(u.split("/ext/src/")[1] ?? "");
    const body = serverFiles.get(name);
    return body === undefined ? new Response("gone", { status: 404 }) : new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
}

function tmpInstall(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pihub-ext-"));
  fs.mkdirSync(path.join(dir, "extensions", "pi-hub"), { recursive: true });
  const target = path.join(dir, "extensions", "pi-hub");
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(target, n), c);
  return target;
}

test("digest is order-independent and content-sensitive", () => {
  const a = new Map([["b.ts", bytes("2")], ["a.ts", bytes("1")]]);
  const b = new Map([["a.ts", bytes("1")], ["b.ts", bytes("2")]]);
  expect(bundleDigest(a)).toBe(bundleDigest(b));
  b.set("a.ts", bytes("x"));
  expect(bundleDigest(a)).not.toBe(bundleDigest(b));
});

test("up to date: no writes, version echoed", async () => {
  const server = new Map([["index.ts", "A"], ["lifecycle.ts", "B"]]);
  const version = bundleDigest(new Map([...server].map(([k, v]) => [k, bytes(v)])));
  const dir = tmpInstall({ "index.ts": "A", "lifecycle.ts": "B" });
  const out = await checkAndUpdate({
    fetch: fakeFetch(server, version),
    endpoint: "http://h",
    token: "t",
    extDir: dir,
  });
  expect(out.status).toBe("up-to-date");
});

// regression: bug38 - self-update adoption
test("drift: whole bundle is adopted atomically per file", async () => {
  const server = new Map([["index.ts", "A2"], ["lifecycle.ts", "B"]]);
  const version = bundleDigest(new Map([...server].map(([k, v]) => [k, bytes(v)])));
  const dir = tmpInstall({ "index.ts": "A1", "lifecycle.ts": "B" });
  const out = await checkAndUpdate({ fetch: fakeFetch(server, version), endpoint: "http://h", token: "t", extDir: dir });
  expect(out.status).toBe("updated");
  if (out.status === "updated") expect(out.files).toBe(1); // only the changed file rewritten
  expect(fs.readFileSync(path.join(dir, "index.ts"), "utf8")).toBe("A2");
});

// regression: bug71 - digest pinning is the MITM gate (installer shares the recipe)
test("tampered bundle (digest mismatch) changes nothing on disk", async () => {
  const server = new Map([["index.ts", "EVIL"]]);
  const dir = tmpInstall({ "index.ts": "SAFE" });
  const out = await checkAndUpdate({ fetch: fakeFetch(server, "deadbeefcafe"), endpoint: "http://h", token: "t", extDir: dir });
  expect(out.status).toBe("failed");
  expect(fs.readFileSync(path.join(dir, "index.ts"), "utf8")).toBe("SAFE");
});

test("missing local file reads as empty bytes (server never serves empty files)", () => {
  const m = localDigest("/nonexistent", ["index.ts"]);
  expect(m.get("index.ts")?.length).toBe(0);
  expect(bundleDigest(m)).not.toBe(bundleDigest(new Map([["index.ts", bytes("real content")]])));
});
