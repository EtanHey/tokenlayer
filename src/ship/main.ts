#!/usr/bin/env bun
import { writeOut, writeErr, installErrorHandlers } from '../lib/egress';
installErrorHandlers();
// tokenlayer-ship: tail Claude Code / Codex / Antigravity / Kiro / T3 JSONL into ClickHouse session_events.
// Usage:
//   bun src/ship/main.ts                         # daemon: every TOKENLAYER_SHIP_INTERVAL_MS (default 10s)
//   bun src/ship/main.ts --backfill [--since <date>] [--rate-mb 5]   # one pass over everything, then exit
// Env (or files in TOKENLAYER_ENV_FILES, default ~/.config/tokenlayer/{ship,clickhouse}.env):
//   TOKENLAYER_MACHINE (required: m4 | m1), CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, CLICKHOUSE_DB,
//   TOKENLAYER_CLAUDE_DIR (default ~/.claude/projects), TOKENLAYER_CODEX_DIR (default ~/.codex/sessions),
//   TOKENLAYER_ANTIGRAVITY_CLI_DIR and TOKENLAYER_T3_ANTIGRAVITY_DIR (defaults documented in README),
//   TOKENLAYER_CURSOR_DIR (default ~/.cursor/projects), TOKENLAYER_CURSOR_T3_STATE (default ~/.t3/userdata/statev2.sqlite),
//   TOKENLAYER_KIRO_DIR (default ~/.kiro/sessions), TOKENLAYER_KIRO_T3_STATE (default ~/.t3/userdata/statev2.sqlite),
//   TOKENLAYER_SHIP_STATE (default ~/.config/tokenlayer/ship-state.json), TOKENLAYER_SHIP_RATE_MB (default 5).
// The daemon only picks up files without a checkpoint if they changed in the last day; run --backfill once for history,
// with a TOKENLAYER_SHIP_STATE of its own: one process per state file (src/lib/state-lock.ts).
import { generationJournal, loadState } from "./state";
import { limitDaemonLog } from "../lib/daemon-log";
import { existsSync } from "node:fs";
import { verifySessionSchema } from "../lib/session-schema";
import { ClickHouse, fixed } from "../lib/clickhouse";
import { RetryingClickHouse } from "../lib/clickhouse-retry";
import { expandHome, loadEnvFiles } from "../lib/env";
import { lockShipState } from "../lib/state-lock";
import { shipOnce, type ShipOptions } from "./ship";
import { Heartbeat, HEARTBEAT_EVERY_MS, type PassOutcome } from "./heartbeat";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

// Offline rollback after an unclean exit. Never start a ship pass in this mode.
if (args.includes("--fold-generations")) {
  if (args.length !== 2 || args[0] !== "--fold-generations" || !args[1]) throw Error("expected --fold-generations <statePath>");
  if (!existsSync(args[1]) && !existsSync(args[1] + ".generations")) throw Error(`no progress or journal for ${args[1]}`);
  lockShipState("tokenlayer-ship", args[1], "Stop the writer before folding.");
  generationJournal(args[1] + ".generations").fold();
  process.exit(0);
}

const backfill = args.includes("--backfill");
if (!backfill) limitDaemonLog("ship");
const env = loadEnvFiles(
  (process.env.TOKENLAYER_ENV_FILES ?? "~/.config/tokenlayer/ship.env:~/.config/tokenlayer/clickhouse.env").split(":"),
);
const machine = env.TOKENLAYER_MACHINE;
if (!machine) {
  writeErr("tokenlayer-ship: TOKENLAYER_MACHINE is not set (m4 | m1)");
  process.exit(2);
}

const since = flag("--since");
const sinceMs = since ? Date.parse(since) : backfill ? undefined : Date.now() - 24 * 3600 * 1000;
if (since && Number.isNaN(sinceMs)) {
  writeErr(`tokenlayer-ship: bad --since ${String(since)}`);
  process.exit(2);
}
const rateMb = Number(flag("--rate-mb") ?? env.TOKENLAYER_SHIP_RATE_MB ?? 5);

const opts: ShipOptions = {
  cache: backfill ? undefined : {},
  fileFailureBackoff: !backfill,
  machine,
  cursorT3StatePath: expandHome(env.TOKENLAYER_CURSOR_T3_STATE ?? "~/.t3/userdata/statev2.sqlite"),
  kiroT3StatePath: expandHome(env.TOKENLAYER_KIRO_T3_STATE ?? "~/.t3/userdata/statev2.sqlite"),
  roots: [
    { kind: "cursor", dir: expandHome(env.TOKENLAYER_CURSOR_DIR ?? "~/.cursor/projects") },
    { kind: "kiro", dir: expandHome(env.TOKENLAYER_KIRO_DIR ?? "~/.kiro/sessions") },
    { kind: "claude", dir: expandHome(env.TOKENLAYER_CLAUDE_DIR ?? "~/.claude/projects") },
    { kind: "codex", dir: expandHome(env.TOKENLAYER_CODEX_DIR ?? "~/.codex/sessions") },
    { kind: "antigravity-cli", dir: expandHome(env.TOKENLAYER_ANTIGRAVITY_CLI_DIR ?? "~/.gemini/antigravity-cli/brain") },
    { kind: "t3-antigravity", dir: expandHome(env.TOKENLAYER_T3_ANTIGRAVITY_DIR ?? "~/.t3/userdata/providers/antigravity") },
  ],
  clickhouse: fixed(RetryingClickHouse.fromEnv(env)),
  statePath: expandHome(env.TOKENLAYER_SHIP_STATE ?? "~/.config/tokenlayer/ship-state.json"),
  sinceMs,
  rateBytesPerSec: Math.round(rateMb * 1024 * 1024),
  log: (m) => (m.startsWith("file failure;") ? writeErr : writeOut)(`${new Date().toISOString()} ${m}`),
};
const intervalMs = Number(env.TOKENLAYER_SHIP_INTERVAL_MS ?? 10_000);

lockShipState("tokenlayer-ship", opts.statePath, backfill ? "Give this backfill a state file of its own with TOKENLAYER_SHIP_STATE."
  : "The launchd job tries again by itself; if this goes on, stop that process.");
loadState(opts.statePath);
await verifySessionSchema(opts.clickhouse);

let stopping = false, folded = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));

// The daemon's heartbeat (src/ship/heartbeat.ts). A backfill is not the daemon, so it never beats: a manual run
// must not make a dead daemon look alive. A plain ClickHouse has no unsent retries, so a down store never stalls the loop.
const heartbeat = backfill ? undefined : new Heartbeat(new ClickHouse(opts.clickhouse.config), machine, HEARTBEAT_EVERY_MS,
  (m) => writeErr(`${new Date().toISOString()} tokenlayer-ship: ${m}`));

do {
  const started = Date.now();
  let pass: PassOutcome = { files: 0, lines: 0, bytes: 0, deferredStore: 0, durationMs: 0 };
  try {
    const r = await shipOnce({ ...opts, shouldStop: () => stopping });
    pass = { ...r, deferredStore: r.deferredStore, durationMs: Date.now() - started };
    if (r.lines || r.resets) {
      writeOut(`${new Date().toISOString()} files=${r.files} lines=${r.lines} bytes=${r.bytes} resets=${r.resets} deferred=${r.deferred ?? 0}`);
    }
  } catch (err) {
    pass = { ...pass, durationMs: Date.now() - started, error: err };
    writeErr(`${new Date().toISOString()} tokenlayer-ship: ${(err as Error).message}`);
    // Daemon file failures already logged their retry deadline through opts.log.
    // One-shot runs and store outages keep their existing aggregate cause diagnostics.
    if (err instanceof AggregateError) for (const cause of err.errors) {
      if (cause instanceof Error && (!opts.fileFailureBackoff || cause.name === "StoreUnreachableError")) writeErr(cause.message);
    }
    if (backfill) process.exitCode = 1;
  }
  if (stopping && !backfill) {
    generationJournal(opts.statePath + ".generations").fold();
    folded = true;
  }
  await heartbeat?.beat(pass);
  if (backfill) {
    if (stopping) {
      writeErr("tokenlayer-ship: backfill stopped early");
      process.exitCode = 1;
    }
    break;
  }
  const wait = Math.max(0, intervalMs - (Date.now() - started));
  for (let waited = 0; waited < wait && !stopping; waited += 250) await Bun.sleep(Math.min(250, wait - waited));
} while (!stopping);
// A signal can also arrive while the heartbeat or idle wait is already in flight.
if (!backfill && !folded) generationJournal(opts.statePath + ".generations").fold();
