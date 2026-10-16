/**
 * Local configuration for pi-hub.
 *
 * Files (under ~/.pi/agent/pi-hub/, directory 0700):
 *   config.json      { "endpoint": "https://hub.example.com", "installation_id"?: string }
 *   credentials.json { "token": "phub_..." }                 (0600, never logged)
 *
 * Writes are atomic: tmp file in the same directory + rename.
 * Endpoint must be https:// or explicitly http://localhost / http://127.0.0.1.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface HubConfig {
  endpoint: string;
  installation_id?: string;
  /** Explicit user opt-in for plaintext http to a non-localhost (trusted LAN) endpoint. */
  allow_insecure?: boolean;
}

export interface HubCredentials {
  token: string;
}

export interface LoadedConfig {
  dir: string;
  configPath: string;
  credentialsPath: string;
  config: HubConfig | null;
  configError?: string;
  credentials: HubCredentials | null;
  credentialsError?: string;
  /** config + credentials both present and valid. */
  usable: boolean;
  wsUrl?: string;
}

export function agentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR;
  return env && env.length > 0 ? env : path.join(os.homedir(), ".pi", "agent");
}

export function hubDir(): string {
  return process.env.PI_HUB_DIR && process.env.PI_HUB_DIR.length > 0
    ? process.env.PI_HUB_DIR
    : path.join(agentDir(), "pi-hub");
}

/** Ensure the hub directory exists with 0700 permissions. Best-effort chmod. */
export function ensureHubDir(dir = hubDir()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

/** True when a URL is plaintext http to a non-localhost host. */
export function isInsecureEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    return (
      url.protocol === "http:" &&
      !(url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1")
    );
  } catch {
    return false;
  }
}

/** Validate an endpoint string. Returns an error message, or null when valid. */
export function validateEndpoint(raw: string, allowInsecure = false): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return "endpoint is empty";
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "endpoint is not a valid URL";
  }
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:") {
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1") {
      return null;
    }
    if (allowInsecure) return null;
    return "http:// is only allowed for localhost / 127.0.0.1 (set allow_insecure for a trusted LAN endpoint)";
  }
  return "endpoint must use https:// (or http://localhost)";
}

/** Convert an https endpoint into the agent websocket URL. */
export function endpointToWsUrl(endpoint: string): string {
  const url = new URL(endpoint.trim());
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.hash = "";
  url.search = "";
  const base = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${base}/api/v1/agent/ws`;
}

/** Atomic write: write tmp file in same dir, then rename. mode applies to the file. */
export function atomicWrite(filePath: string, data: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, data, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    /* best effort */
  }
  fs.renameSync(tmp, filePath);
}

function readJson(filePath: string): unknown {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

export function loadConfig(dir = hubDir()): LoadedConfig {
  const configPath = path.join(dir, "config.json");
  const credentialsPath = path.join(dir, "credentials.json");
  const out: LoadedConfig = { dir, configPath, credentialsPath, config: null, credentials: null, usable: false };

  if (fs.existsSync(configPath)) {
    try {
      const obj = readJson(configPath) as any;
      if (obj && typeof obj === "object" && typeof obj.endpoint === "string") {
        const allowInsecure = obj.allow_insecure === true;
        const err = validateEndpoint(obj.endpoint, allowInsecure);
        if (err) {
          out.configError = err;
        } else {
          out.config = { endpoint: obj.endpoint.trim() };
          if (allowInsecure) out.config.allow_insecure = true;
          if (typeof obj.installation_id === "string") out.config.installation_id = obj.installation_id;
        }
      } else {
        out.configError = "config.json missing string field 'endpoint'";
      }
    } catch (e) {
      out.configError = `cannot read config.json: ${(e as Error).message}`;
    }
  }

  if (fs.existsSync(credentialsPath)) {
    try {
      const obj = readJson(credentialsPath) as any;
      if (obj && typeof obj === "object" && typeof obj.token === "string" && obj.token.length > 0) {
        out.credentials = { token: obj.token };
      } else {
        out.credentialsError = "credentials.json missing string field 'token'";
      }
    } catch (e) {
      out.credentialsError = `cannot read credentials.json: ${(e as Error).message}`;
    }
  }

  if (out.config && out.credentials) {
    try {
      out.wsUrl = endpointToWsUrl(out.config.endpoint);
      out.usable = true;
    } catch (e) {
      out.configError = `cannot derive websocket URL: ${(e as Error).message}`;
    }
  }
  return out;
}

export function writeConfig(config: HubConfig, dir = hubDir()): void {
  const err = validateEndpoint(config.endpoint, config.allow_insecure === true);
  if (err) throw new Error(err);
  ensureHubDir(dir);
  atomicWrite(path.join(dir, "config.json"), JSON.stringify(config, null, 2) + "\n", 0o600);
}

export function writeCredentials(creds: HubCredentials, dir = hubDir()): void {
  if (!creds || typeof creds.token !== "string" || creds.token.trim().length === 0) {
    throw new Error("token is empty");
  }
  ensureHubDir(dir);
  atomicWrite(path.join(dir, "credentials.json"), JSON.stringify({ token: creds.token.trim() }, null, 2) + "\n", 0o600);
}

/** Redact an id for display: rt_abc1..b624 style. */
export function redactId(id: string | undefined | null): string {
  if (!id) return "-";
  if (id.length <= 8) return id;
  return `${id.slice(0, 4)}...${id.slice(-4)}`;
}

/** Never log the token: this helper exists so call sites are explicit. */
export function redactSecret(_token: string | undefined | null): string {
  return _token ? "present (redacted)" : "missing";
}
