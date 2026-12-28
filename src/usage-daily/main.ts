#!/usr/bin/env bun
import { ClickHouse, fixed } from "../lib/clickhouse";
import { installErrorHandlers, writeBackfillReport, writeErr, writeOut } from "../lib/egress";
import { expandHome, loadEnvFiles } from "../lib/env";
import type { ShipRoot } from "../ship/ship";
import { backfillDaily, formatClientMonthTable, formatHarnessMonthTable, formatLowerGroup } from "./backfill";
import { rollupDaily } from "./rollup";
import { parseIsoDay } from "./types";

export type CliCommand =
  | {
      command: "backfill";
      apply: boolean;
      replace: boolean;
      allowLower: boolean;
      allowPartial: boolean;
      since?: string;
      machine?: string;
      offline: boolean;
      json: boolean;
      help: boolean;
    }
  | {
      command: "rollup";
      apply: boolean;
      days: number;
      all: boolean;
      full: boolean;
      machine?: string;
      json: boolean;
      help: boolean;
    };

export const USAGE_TEXT = [
  "Usage:",
  "  bin/tokenlayer backfill-daily [--dry-run | --apply [--allow-partial]] [--replace [--allow-lower]] [--since YYYY-MM-DD] [--machine m1|m4] [--offline] [--json]",
  "  bin/tokenlayer rollup-daily [--days N | --all] [--full] [--dry-run] [--machine m1|m4] [--json]",
].join("\n");

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const args = [...argv];
  const sub = args.shift();
  if (sub === "--help" || sub === "-h" || !sub) {
    return { command: "backfill", apply: false, replace: false, allowLower: false, allowPartial: false, offline: false, json: false, help: true };
  }
  if (sub !== "backfill" && sub !== "rollup") {
    throw new Error(`unknown subcommand: ${sub}\n${USAGE_TEXT}`);
  }

  let dryRun = false;
  let apply = false;
  let replace = false;
  let allowLower = false;
  let allowPartial = false;
  let since: string | undefined;
  let machine: string | undefined;
  let days = 7;
  let hasDays = false;
  let all = false;
  let full = false;
  let offline = false;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--replace" && sub === "backfill") {
      replace = true;
    } else if (arg === "--allow-lower" && sub === "backfill") {
      allowLower = true;
    } else if (arg === "--allow-partial" && sub === "backfill") {
      allowPartial = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--offline" && sub === "backfill") {
      offline = true;
    } else if (arg === "--all" && sub === "rollup") {
      all = true;
    } else if (arg === "--full" && sub === "rollup") {
      full = true;
    } else if (arg === "--since" && sub === "backfill") {
      const val = args[++i];
      if (!val || val.startsWith("--")) throw new Error("missing value for --since");
      const parsed = parseIsoDay(val);
      if (!parsed) throw new Error(`invalid --since date (expected YYYY-MM-DD): ${val}`);
      since = parsed;
    } else if (arg === "--days" && sub === "rollup") {
      const val = args[++i];
      if (!val || !/^\d+$/.test(val)) throw new Error(`invalid --days value: ${String(val)}`);
      days = Number(val);
      if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw new Error(`--days out of range: ${days}`);
      hasDays = true;
    } else if (arg === "--machine") {
      const val = args[++i];
      if (!val || val.startsWith("--") || !/^[a-zA-Z0-9._-]+$/.test(val)) throw new Error(`invalid --machine value: ${String(val)}`);
      machine = val;
    } else {
      throw new Error(`unknown option: ${arg}\n${USAGE_TEXT}`);
    }
  }

  if (dryRun && apply) throw new Error("cannot pass both --dry-run and --apply");
  if (sub === "backfill") {
    if (apply && offline) throw new Error("cannot pass --offline with --apply");
    if (replace && offline) throw new Error("cannot pass --offline with --replace");
    if (allowLower && !replace) throw new Error("--allow-lower requires --replace");
    if (allowPartial && !apply) throw new Error("--allow-partial requires --apply");
    return { command: "backfill", apply, replace, allowLower, allowPartial, since, machine, offline, json, help };
  }
  if (all && hasDays) throw new Error("cannot pass both --all and --days");
  return { command: "rollup", apply: !dryRun, days, all, full, machine, json, help };
}

function defaultRoots(env: Record<string, string | undefined>): ShipRoot[] {
  return [
    { kind: "cursor", dir: expandHome(env.TOKENLAYER_CURSOR_DIR ?? "~/.cursor/projects") },
    { kind: "kiro", dir: expandHome(env.TOKENLAYER_KIRO_DIR ?? "~/.kiro/sessions") },
    { kind: "claude", dir: expandHome(env.TOKENLAYER_CLAUDE_DIR ?? "~/.claude/projects") },
    { kind: "codex", dir: expandHome(env.TOKENLAYER_CODEX_DIR ?? "~/.codex/sessions") },
    { kind: "antigravity-cli", dir: expandHome(env.TOKENLAYER_ANTIGRAVITY_CLI_DIR ?? "~/.gemini/antigravity-cli/brain") },
    { kind: "t3-antigravity", dir: expandHome(env.TOKENLAYER_T3_ANTIGRAVITY_DIR ?? "~/.t3/userdata/providers/antigravity") },
  ];
}

function loadRuntimeEnv(apply: boolean): Record<string, string | undefined> {
  const defaultFiles = apply
    ? "~/.config/tokenlayer/ship.env:~/.config/tokenlayer/clickhouse.env:~/.config/tokenlayer/clickhouse-writer.env"
    : "~/.config/tokenlayer/ship.env:~/.config/tokenlayer/clickhouse.env";
  const raw = process.env.TOKENLAYER_ENV_FILES ?? defaultFiles;
  const files = raw.split(":").filter(Boolean);
  return loadEnvFiles(files);
}

if (import.meta.main) {
  installErrorHandlers();
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.help) {
      writeOut(USAGE_TEXT);
      process.exit(0);
    }

    const env = loadRuntimeEnv(parsed.apply);

    if (parsed.command === "backfill") {
      const machine = parsed.machine ?? env.TOKENLAYER_MACHINE;
      if (!machine) {
        writeErr("tokenlayer backfill-daily: set --machine <m1|m4> or TOKENLAYER_MACHINE");
        process.exit(2);
      }
      let ch: ClickHouse | undefined;
      if (!parsed.offline) {
        const candidate = fixed(ClickHouse.fromEnv(env), "usage_daily");
        if (parsed.apply || parsed.replace) {
          ch = candidate;
        } else if (env.CLICKHOUSE_URL || env.CLICKHOUSE_PASSWORD) {
          ch = candidate;
        }
      }
      const res = await backfillDaily({
        machine,
        roots: defaultRoots(env),
        clickhouse: ch,
        apply: parsed.apply,
        replace: parsed.replace,
        allowLower: parsed.allowLower,
        allowPartial: parsed.allowPartial,
        since: parsed.since,
        kiroT3StatePath: expandHome(env.TOKENLAYER_KIRO_T3_STATE ?? "~/.t3/userdata/statev2.sqlite"),
        cursorT3StatePath: expandHome(env.TOKENLAYER_CURSOR_T3_STATE ?? "~/.t3/userdata/statev2.sqlite"),
        onWarning: (msg) => writeErr(msg),
      });

      if (parsed.json) {
        writeBackfillReport(res);
      } else {
        writeOut(
          `backfill-daily mode=${res.mode} replace=${res.replace} allow_lower=${res.allowLower} machine=${res.machine} since=${res.since ?? "all"} cutoff_day=${res.cutoffDay ?? "none"} agy_cutoff_day=${res.agyCutoffDay ?? "none"}`,
        );
        writeOut(
          `provenance: files_scanned=${res.filesScanned} files_skipped=${res.filesSkippedBySince} files_failed=${res.filesFailed} source_paths=${res.sourcePaths} first_day=${res.firstDay ?? "none"} last_day=${res.lastDay ?? "none"} planned_rows=${res.plannedRows} skipped_live_rows=${res.skippedLiveRows} skipped_existing_days=${res.skippedExistingDays.length} skipped_existing_rows=${res.skippedExistingRows} rows_written=${res.rowsWritten} tombstones=${res.tombstonesWritten}`,
        );
        if (res.filesFailed) writeOut(`failed files by kind: ${JSON.stringify(res.failuresByKind)}`);
        if (res.skippedExistingDays.length > 0) {
          writeOut(`skipped existing machine-days (${res.machine}): ${res.skippedExistingDays.join(", ")}`);
        }
        if (res.replacedDays.length > 0) {
          writeOut(`replaced machine-days (${res.machine}): ${res.replacedDays.join(", ")}`);
        }
        if (res.lowerDays.length > 0 && !res.allowLower) {
          writeOut(`warning: --replace would lower total tokens on ${res.lowerDays.length} machine-day(s) (pass --allow-lower to override):`);
          for (const d of res.lowerDays) {
            writeOut(`  ${res.machine} ${d.day}: old=${d.oldTokens} new=${d.newTokens} (delta=${d.newTokens - d.oldTokens})`);
          }
        }
        if (res.lowerGroups.length > 0 && !res.allowLower) {
          writeOut(`warning: --replace would lower ${res.lowerGroups.length} project/model counter(s) (pass --allow-lower to override):`);
          for (const g of res.lowerGroups) writeOut(`  ${res.machine} ${formatLowerGroup(g)}`);
        }
        writeOut("all local files (client x month):");
        writeOut(formatClientMonthTable(res.allByClientMonth));
        if (res.cutoffDay !== null || res.agyCutoffDay !== null || res.skippedExistingDays.length > 0) {
          writeOut("backfill-eligible (< live cutoff, client x month):");
          writeOut(formatClientMonthTable(res.plannedByClientMonth));
        }
        writeOut("all local files (harness x month):");
        writeOut(formatHarnessMonthTable(res.allByHarnessMonth));
        if (res.cutoffDay !== null || res.agyCutoffDay !== null || res.skippedExistingDays.length > 0) {
          writeOut("backfill-eligible (< live cutoff, harness x month):");
          writeOut(formatHarnessMonthTable(res.plannedByHarnessMonth));
        }
      }
    } else {
      const ch = fixed(ClickHouse.fromEnv(env), "usage_daily");
      const res = await rollupDaily(ch, {
        all: parsed.all,
        days: parsed.days,
        machine: parsed.machine,
        apply: parsed.apply,
        full: parsed.full,
        // Set but empty: keep nothing and compute everything on every run.
        statePath: expandHome(env.TOKENLAYER_USAGE_DAILY_STATE ?? "~/.local/state/tokenlayer/usage-daily.json") || undefined,
        onWarning: (msg) => writeErr(msg),
      });
      if (parsed.json) {
        writeOut(JSON.stringify({ ...res, rows: undefined }, null, 2));
      } else {
        writeOut(
          `rollup-daily mode=${res.mode} applied=${res.applied} window_start=${res.windowStartDay ?? "all"} today_il=${res.todayIl} rows_computed=${res.rowsComputed} rows_written=${res.rowsWritten} tombstones=${res.tombstonesWritten} first_day=${res.firstDay ?? "none"} last_day=${res.lastDay ?? "none"} source_paths=${res.sourcePaths} read=${res.read.mode} paths_read=${res.read.pathsRead ?? "all"} check=${res.read.check}${res.read.fault ? " ROLLUP_FAULT" : ""}`,
        );
        if (res.heldGroups.length > 0) {
          writeOut(`held groups (left unchanged, not relabelled): ${res.heldGroups.length}`);
          for (const g of res.heldGroups) {
            writeOut(`  ${g.machine} ${g.day} client=${g.client} project=${g.project} model=${g.model || "(none)"} reason=${g.reason}${g.warning ? " " + g.warning : ""}`);
          }
        }
      }
    }
  } catch (err) {
    writeErr(`tokenlayer: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
