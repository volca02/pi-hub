/**
 * pi-hub extension entry point.
 *
 * Extension-factory rule (spec 5.1/5.5): the factory ONLY registers event
 * handlers and commands. No timers, sockets, or filesystem polling here. The
 * connection worker starts asynchronously from session_start, scoped to a
 * generation token; session_shutdown tears it down idempotently.
 */

import { doctorReport, doctorText, runProbe, type DoctorOptions } from "./doctor.ts";
import { registerEventHandlers } from "./events.ts";
import { Lifecycle } from "./lifecycle.ts";
import type { ExtensionAPIT, ExtensionCommandContextT } from "./pi-shim.js";
import { hubOff, hubOn, hubReconnect, hubSetup } from "./setup.ts";
import { StatusStore } from "./status.ts";

const PI_VERSION = "1.0.3"; // version this extension was verified against

export default function piHubExtension(pi: ExtensionAPIT): void {
  const status = new StatusStore();
  const lc = new Lifecycle({ status, piVersion: PI_VERSION });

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
}
