/**
 * /hub-setup - interactive setup (spec 7.2), plus /hub-on /hub-off /hub-reconnect.
 *
 * Noninteractive compatibility: when ctx.hasUI is false, print instructions
 * and return; never hang. The Pi chat UI cannot mask secret input, so we warn
 * and recommend the installer for hostile terminals.
 */

import {
  ensureHubDir,
  hubDir,
  isInsecureEndpoint,
  loadConfig,
  validateEndpoint,
  writeConfig,
  writeCredentials,
} from "./config.ts";
import type { Lifecycle } from "./lifecycle.ts";
import type { ExtensionCommandContextT } from "./pi-shim.js";

export const SETUP_INSTRUCTIONS = [
  "Pi Hub setup (non-interactive):",
  `  1. endpoint file: ${hubDir()}/config.json          {"endpoint":"https://hub.example.com"}`,
  `  2. token file:    ${hubDir()}/credentials.json     {"token":"phub_..."}   (chmod 600)`,
  "  3. run: installer/install.sh --endpoint https://hub.example.com  (token via stdin, never argv)",
  "  4. then run /hub-reconnect in pi.",
  "  Note: removing local credentials does NOT revoke the token server-side; revoke in the web UI.",
].join("\n");

export async function hubSetup(ctx: ExtensionCommandContextT, lc: Lifecycle): Promise<void> {
  lc.refreshConfig();
  const current = lc.config;

  if (!ctx.hasUI) {
    ctx.ui.notify("hub-setup: no interactive UI available (mode " + ctx.mode + ")", "warning");
    // Print instructions instead of hanging.
    ctx.ui.notify(SETUP_INSTRUCTIONS, "info");
    return;
  }

  ctx.ui.notify(
    `Current endpoint: ${current?.config?.endpoint ?? "(unset)"} · token: ${
      current?.credentials ? "present" : "missing"
    } · state: ${lc.status.snapshot().state}`,
    "info",
  );

  const endpoint = await ctx.ui.input(
    "Pi Hub endpoint URL",
    current?.config?.endpoint ?? "https://hub.example.com",
  );
  if (endpoint === undefined) return; // cancelled
  // Plaintext remote endpoints need an explicit opt-in (trusted LAN setups).
  let allowInsecure = current?.config?.allow_insecure ?? false;
  if (!allowInsecure && isInsecureEndpoint(endpoint)) {
    const ok = await ctx.ui.confirm(
      "Use insecure HTTP endpoint?",
      `${endpoint.trim()} is not localhost and uses no TLS; tokens and prompts travel unencrypted. Only proceed on a trusted LAN.`,
    );
    if (!ok) return;
    allowInsecure = true;
  }
  const epErr = validateEndpoint(endpoint, allowInsecure);
  if (epErr) {
    ctx.ui.notify(`Invalid endpoint: ${epErr}`, "error");
    return;
  }

  const token = await ctx.ui.editor(
    "Pi Hub token (WARNING: the chat UI does not mask this input - it may be visible on screen and in scrollback. On hostile terminals use the installer, which reads the token via hidden stdin.)",
    current?.credentials ? "" : "",
  );
  if (token === undefined || token.trim().length === 0) {
    ctx.ui.notify("hub-setup: token entry cancelled", "warning");
    return;
  }

  // Explicit replacement confirmation.
  const replacing = Boolean(current?.config || current?.credentials);
  if (replacing) {
    const ok = await ctx.ui.confirm("Replace existing Pi Hub configuration?", "Existing config/token will be overwritten.");
    if (!ok) return;
  }

  try {
    ensureHubDir();
    writeConfig({ endpoint: endpoint.trim(), allow_insecure: allowInsecure || undefined });
    writeCredentials({ token: token.trim() });
  } catch (e) {
    ctx.ui.notify(`hub-setup: write failed: ${(e as Error).message}`, "error");
    return;
  }

  // Never echo the token. Reload into the lifecycle and reconnect in background.
  lc.refreshConfig();
  lc.reconnect(null);
  ctx.ui.notify("pi-hub: configured; connecting in background. Run /hub-doctor to check.", "info");
}

export function hubReconnect(ctx: ExtensionCommandContextT, lc: Lifecycle): void {
  const cfg = loadConfig();
  lc.config = cfg;
  lc.refreshConfig();
  lc.setDisabled(false);
  lc.reconnect(null);
  ctx.ui.notify(
    cfg.usable ? "pi-hub: reconnect requested (background)." : "pi-hub: not configured - run /hub-setup or the installer.",
    cfg.usable ? "info" : "warning",
  );
}

export function hubOff(ctx: ExtensionCommandContextT, lc: Lifecycle): void {
  lc.setDisabled(true);
  ctx.ui.notify("pi-hub: disabled (Hub: off). Use /hub-on to re-enable.", "info");
}

export function hubOn(ctx: ExtensionCommandContextT, lc: Lifecycle): void {
  lc.setDisabled(false);
  lc.refreshConfig();
  lc.reconnect(null);
  ctx.ui.notify("pi-hub: enabled; connecting in background.", "info");
}
