/**
 * pi-hub extension entry point.
 *
 * Extension-factory rule (spec 5.1/5.5): the factory ONLY registers event
 * handlers and commands. No timers, sockets, or filesystem polling here. The
 * connection worker starts asynchronously from session_start, scoped to a
 * generation token; session_shutdown tears it down idempotently.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { agentDir } from "./config.ts";
import { doctorReport, doctorText, runProbe, type DoctorOptions } from "./doctor.ts";
import { registerEventHandlers } from "./events.ts";
import { Lifecycle } from "./lifecycle.ts";
import type { ExtensionAPIT, ExtensionCommandContextT } from "./pi-shim.js";
import { hubOff, hubOn, hubReconnect, hubSetup } from "./setup.ts";
import { StatusStore } from "./status.ts";
import { bundleDigest, checkAndUpdate, localDigest } from "./update.ts";

const PI_VERSION = "1.0.3"; // version this extension was verified against

export default function piHubExtension(pi: ExtensionAPIT): void {
  const status = new StatusStore();
  /* installed location per the installer contract: <agent dir>/extensions/pi-hub */
  const EXT_DIR = path.join(agentDir(), "extensions", "pi-hub");
  let extVersion = "dev";
  try {
    const own = fs.readdirSync(EXT_DIR).filter((f) => f.endsWith(".ts")).sort();
    if (own.length > 0) extVersion = `bundle ${bundleDigest(localDigest(EXT_DIR, own))}`;
  } catch {
    /* running from a checkout or partial install: version stays "dev" */
  }
  const lc = new Lifecycle({ status, piVersion: PI_VERSION, extVersion });

  /* Self-update policy: on each fresh connection the hub's bundle is adopted
     when it differs (installed dirs only). Updates land on disk; /reload
     applies them - running code is never swapped mid-turn. */
  const runUpdate = async (manual: boolean): Promise<string> => {
    // developer checkouts update only via /hub-update; installed dirs track the hub
    if (!manual && !EXT_DIR.includes(`${path.sep}extensions${path.sep}`)) return "skipped: not an installed dir";
    const cfg = lc.config ?? lc.refreshConfig();
    if (!cfg.usable || !cfg.config?.endpoint || !cfg.credentials?.token) {
      return "pi-hub: not configured - cannot check for updates";
    }
    // The bundle is unsigned; the transport is the only signature. Silent
    // auto-adopt therefore runs on https (or loopback) only - a plaintext
    // endpoint must be updated deliberately via /hub-update.
    const url = cfg.config.endpoint;
    const secure = url.startsWith("https://") || /^https?:\/\/(localhost|127\.|\[::1\])/.test(url);
    if (!manual && !secure) return "skipped: auto-update requires https (run /hub-update manually)";
    const out = await checkAndUpdate({
      fetch: globalThis.fetch,
      endpoint: cfg.config.endpoint,
      token: cfg.credentials.token,
      extDir: EXT_DIR,
    });
    const msg =
      out.status === "up-to-date"
        ? `pi-hub extension up to date (${out.version})`
        : out.status === "updated"
          ? `pi-hub extension updated to ${out.version} (${out.files} files) - run /reload to apply`
          : `pi-hub update failed: ${out.reason}`;
    if (manual || out.status !== "up-to-date") lc.getCurrentCtx()?.ui.notify(msg, out.status === "failed" ? "warning" : "info");
    return msg;
  };
  lc.onSynced = () => {
    void runUpdate(false).catch(() => undefined);
  };

  // Event handlers: synchronous normalize + bounded enqueue only.
  registerEventHandlers(pi, lc);

  const parseDoctorOptions = (args: string): DoctorOptions => ({
    probe: /(^|\s)--probe(\s|$)/.test(args),
    verbose: /(^|\s)--verbose(\s|$)/.test(args),
    json: /(^|\s)--json(\s|$)/.test(args),
  });

  pi.registerCommand("hub-doctor", {
    description: "Pi Hub diagnostics (read-only). Options: --probe --verbose --json",
    handler: async (args: string, ctx: ExtensionCommandContextT) => {
      try {
        lc.captureContext(ctx);
        const opts = parseDoctorOptions(args);
        let probe;
        if (opts.probe) {
          ctx.ui.notify("pi-hub doctor: probing endpoint (bounded 5s, read-only)...", "info");
          probe = await runProbe(lc.config ?? lc.refreshConfig(), 5000);
        }
        const text = opts.json ? JSON.stringify(doctorReport(lc, opts, probe), null, 2) : doctorText(lc, opts, probe);
        ctx.ui.notify(text, "info");
      } catch (e) {
        ctx.ui.notify(`hub-doctor failed: ${(e as Error).message}`, "error");
      }
    },
  });

  pi.registerCommand("hub-setup", {
    description: "Configure Pi Hub endpoint and token (never logs the token).",
    handler: async (_args: string, ctx: ExtensionCommandContextT) => {
      lc.captureContext(ctx);
      await hubSetup(ctx, lc);
    },
  });

  pi.registerCommand("hub-on", {
    description: "Enable the Pi Hub connection.",
    handler: async (_args: string, ctx: ExtensionCommandContextT) => {
      lc.captureContext(ctx);
      hubOn(ctx, lc);
    },
  });

  pi.registerCommand("hub-off", {
    description: "Disconnect from Pi Hub (keeps local config).",
    handler: async (_args: string, ctx: ExtensionCommandContextT) => {
      lc.captureContext(ctx);
      hubOff(ctx, lc);
    },
  });

  pi.registerCommand("hub-reconnect", {
    description: "Re-read Pi Hub config and reconnect in the background.",
    handler: async (_args: string, ctx: ExtensionCommandContextT) => {
      lc.captureContext(ctx);
      hubReconnect(ctx, lc);
    },
  });

  pi.registerCommand("hub-update", {
    description: "Update the pi-hub extension from the hub (/reload applies it)",
    handler: async (_args: string, ctx: ExtensionCommandContextT) => {
      lc.captureContext(ctx);
      ctx.ui.notify((await runUpdate(true)) + (''), "info");
    },
  });
}
