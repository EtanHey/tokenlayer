#!/usr/bin/env bun
import { writeOut, writeErr, installErrorHandlers } from '../lib/egress';
installErrorHandlers();
// tokenlayer-steer: every 60s, rank the Claude credentials and log the priorities it would give. Read-only (docs/steer.md).
// Usage: bun src/steer/main.ts [--once] [--dry-run] [--snapshots]
//   --dry-run    accepted for old callers; every run only reads.
//   --snapshots  print one snapshot JSON row per credential per tick to stdout (logs go to stderr).
// Env (or the file at TOKENLAYER_ENV, default ~/.config/tokenlayer/hub.env; the process env wins):
//   CLIPROXY_MGMT_KEY, TOKENLAYER_HUB_URL (default http://127.0.0.1:8317), TOKENLAYER_HUB (default m1),
//   TOKENLAYER_STEER_INTERVAL_MS (default 60000)
import { HubClient } from "./client";
import { loadEnv } from "./env";
import { runLoop } from "./loop";
import { tick } from "./steer";

const env = loadEnv(process.env.TOKENLAYER_ENV ?? "~/.config/tokenlayer/hub.env");
const mgmtKey = env.CLIPROXY_MGMT_KEY;
if (!mgmtKey) {
  writeErr("tokenlayer-steer: CLIPROXY_MGMT_KEY is not set");
  process.exit(2);
}

const args = new Set(process.argv.slice(2));
const once = args.has("--once");
const dryRun = args.has("--dry-run");
const hubUrl = env.TOKENLAYER_HUB_URL ?? "http://127.0.0.1:8317";
const configuredMs = Number(env.TOKENLAYER_STEER_INTERVAL_MS);
// A typo must not turn the loop into a tight poll of the hub.
const intervalMs = Number.isFinite(configuredMs) && configuredMs >= 1_000 ? configuredMs : 60_000;
const client = new HubClient(hubUrl, mgmtKey);
const opts = {
  dryRun,
  hub: env.TOKENLAYER_HUB ?? "m1",
  onSnapshot: args.has("--snapshots") ? (rows: object[]) => rows.forEach((r) => writeOut(JSON.stringify(r))) : undefined,
};

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));

const exitCode = await runLoop({
  intervalMs, once, stopping: () => stopping,
  execute: async () => {
    const r = await tick(client, opts);
    if (once) writeErr(`${new Date().toISOString()} tokenlayer-steer: credentials=${r.credentials} changes=${r.changes} errors=${r.errors} patch_errors=${r.patchErrors ?? 0}${dryRun ? " (dry-run)" : ""}`);
    return r;
  },
  log: message => writeErr(`${new Date().toISOString()} tokenlayer-steer: ${message}`),
  sleep: async wait => {
    for (let waited = 0; waited < wait && !stopping; waited += 250)
      await Bun.sleep(Math.min(250, wait - waited));
  },
});
process.exit(exitCode);
