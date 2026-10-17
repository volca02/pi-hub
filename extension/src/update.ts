/**
 * Extension self-update.
 *
 * The hub is the authority on extension code: its manifest response carries
 * `x-ext-version`, a sha256 digest over the sorted `name\0content` of every
 * served .ts file. The extension digests its OWN files with the same function;
 * a mismatch means drift, and the fix is to adopt the hub's bundle wholesale.
 *
 * Safety rules:
 *  - the complete downloaded set must digest to the server version BEFORE any
 *    byte touches disk (a tampered or truncated download changes nothing);
 *  - writes are per-file tmp+rename, only for files that actually differ;
 *  - running code is never patched in place mid-turn: files apply on the next
 *    /reload or session start, and the user is told exactly that;
 *  - auto-update only fires in an installed extensions/ directory; a developer
 *    checkout updates only when asked (/hub-update).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface UpdateDeps {
  fetch: typeof fetch;
  endpoint: string;
  token: string;
  /** directory holding this extension's .ts files */
  extDir: string;
}

export type UpdateOutcome =
  | { status: "up-to-date"; version: string }
  | { status: "updated"; version: string; files: number }
  | { status: "failed"; reason: string };

export function bundleDigest(files: Map<string, Uint8Array>): string {
  const h = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    h.update(name);
    h.update("\0");
    h.update(files.get(name) as Uint8Array);
  }
  return h.digest("hex").slice(0, 12);
}

/** digest of the local install for the given file list (missing file = empty) */
export function localDigest(extDir: string, files: string[]): Map<string, Uint8Array> {
  const m = new Map<string, Uint8Array>();
  for (const f of files) {
    let b: Uint8Array;
    try {
      b = new Uint8Array(fs.readFileSync(path.join(extDir, f)));
    } catch {
      b = new Uint8Array(0);
    }
    m.set(f, b);
  }
  return m;
}

export function isInstalledDir(extDir: string): boolean {
  const norm = path.resolve(extDir).split(path.sep);
  return norm.includes("extensions");
}

export async function checkAndUpdate(deps: UpdateDeps): Promise<UpdateOutcome> {
  const auth = { authorization: `Bearer ${deps.token}` };
  try {
    const res = await deps.fetch(`${deps.endpoint}/api/v1/ext/manifest`, { headers: auth });
    if (!res.ok) return { status: "failed", reason: `manifest http ${res.status}` };
    const version = res.headers.get("x-ext-version") ?? "";
    if (!/^[0-9a-f]{12}$/.test(version)) return { status: "failed", reason: "manifest lacks x-ext-version" };
    const body = (await res.json()) as { files?: unknown };
    const files = (Array.isArray(body.files) ? body.files : [])
      .filter((f): f is string => typeof f === "string" && /^[A-Za-z0-9._-]+\.ts$/.test(f));
    if (files.length === 0) return { status: "failed", reason: "empty file list" };

    const local = localDigest(deps.extDir, files);
    if (bundleDigest(local) === version) return { status: "up-to-date", version };

    const next = new Map<string, Uint8Array>();
    for (const f of files) {
      const r = await deps.fetch(`${deps.endpoint}/api/v1/ext/src/${encodeURIComponent(f)}`, { headers: auth });
      if (!r.ok) return { status: "failed", reason: `fetch ${f}: http ${r.status}` };
      next.set(f, new Uint8Array(await r.arrayBuffer()));
    }
    if (bundleDigest(next) !== version) {
      return { status: "failed", reason: "downloaded bundle does not match the server version" };
    }

    let changed = 0;
    for (const [f, bytes] of next) {
      const cur = local.get(f) ?? new Uint8Array(0);
      if (bytes.length === cur.length && Buffer.from(bytes).equals(Buffer.from(cur))) continue;
      const target = path.join(deps.extDir, f);
      const tmp = `${target}.new`;
      fs.writeFileSync(tmp, bytes, { mode: 0o644 });
      fs.renameSync(tmp, target);
      changed += 1;
    }
    return { status: "updated", version, files: changed };
  } catch (e) {
    return { status: "failed", reason: (e as Error).message };
  }
}

/**
 * Auto-update on a fresh connection. Returns null when the policy declines
 * (dev checkout) or nothing was checked; otherwise the outcome to report.
 */
export function autoUpdateOnConnect(deps: UpdateDeps): Promise<UpdateOutcome> | null {
  if (!isInstalledDir(deps.extDir)) return null; // developer checkout: /hub-update only
  return checkAndUpdate(deps);
}
