// Once a day, from 07:30 Israel time: the Codex threads of the last 24 hours that ran past 40 turns or 2 working
// hours, posted to the model check's inbox. Reads our own ClickHouse only: no hub call, no model call, no session file.
// Run by hand (`bun src/modelcheck/codex-long.ts`) it prints the post and writes nothing.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { ClickHouse } from "../lib/clickhouse";
import { formatError, sanitizeOutput, writeOut } from "../lib/egress";
import { loadEnvFiles } from "../lib/env";
import { repoFromCwd } from "../lib/repo";
import { toClickHouseTime } from "../lib/time";

const MIN = 60_000, HOUR = 60 * MIN;
const MAX_TURNS = 40, MAX_WORK_MS = 2 * HOUR, IDLE_GAP_MS = 30 * MIN, ACTIVE_MS = 24 * HOUR, STALE_MS = 2 * HOUR;
const MAX_LINES = 15, POST_FROM = "07:30", QUERY_LIMIT_S = 20;
const MACHINES = ["m1", "m4"];

/** One Codex session file over its whole stored life (30 days at most). `calls` are its model calls, epoch ms. */
export type Thread = { machine: string; path: string; cwd: string; model: string; effort: string; turns: number; calls: number[] };
/** The last shipping pass of a Mac that succeeded, epoch ms by the server's clock. */
export type Beat = { machine: string; last_ok: number };
type Query = (sql: string) => Promise<Record<string, unknown>[]>;

const limits = `SETTINGS max_execution_time=${QUERY_LIMIT_S}, readonly=1`;

/**
 * A turn is one prompt with everything it set off: one task_started line. A model call is one token_count line.
 * Lines count by content hash, so a rewritten file that shipped its lines again counts once.
 */
const threadsSQL = (now: Date) => {
  const table = "tokenlayer.session_events", at = `toDateTime64('${toClickHouseTime(now.getTime())}', 3, 'UTC')`;
  return `WITH active AS (
  SELECT DISTINCT machine, path FROM ${table}
  WHERE type = 'event_msg' AND role = 'token_count' AND ts > ${at} - INTERVAL ${ACTIVE_MS / HOUR} HOUR AND ts <= ${at}
), life AS (
  SELECT machine, path, uniqExactIf(content_hash, role = 'task_started') AS turns,
    arraySort(groupUniqArrayIf(toUnixTimestamp64Milli(ts), role = 'token_count')) AS calls
  FROM ${table} WHERE type = 'event_msg' AND role IN ('task_started', 'token_count') AND (machine, path) IN active
  GROUP BY machine, path
), context AS (
  SELECT machine, path, argMax(cwd, ts) AS cwd, argMax(ifNull(model, ''), ts) AS model,
    argMax(JSONExtractString(raw, 'payload', 'effort'), ts) AS effort
  FROM ${table} WHERE type = 'turn_context' AND (machine, path) IN active GROUP BY machine, path
)
SELECT machine, path, turns, calls, cwd, model, effort FROM life LEFT JOIN context USING (machine, path) ${limits}`;
};

const beatsSQL = `SELECT machine, toUnixTimestamp64Milli(max(ingested_at)) AS last_ok
FROM tokenlayer.ship_heartbeat WHERE result = 'ok' GROUP BY machine ${limits}`;

export async function readCodexThreads(query: Query, now: Date): Promise<{ threads: Thread[]; beats: Beat[] }> {
  const [threads, beats] = await Promise.all([query(threadsSQL(now)), query(beatsSQL)]);
  return {
    threads: threads.map(r => ({ machine: String(r.machine), path: String(r.path), cwd: String(r.cwd), model: String(r.model),
      effort: String(r.effort), turns: Number(r.turns), calls: (r.calls as unknown[]).map(Number) })),
    beats: beats.map(r => ({ machine: String(r.machine), last_ok: Number(r.last_ok) })),
  };
}

/** Threads with a call in the last 24 hours that passed a limit, longest working time first. `calls` are in order. */
export function longThreads(threads: Thread[], now: Date) {
  return threads.map(t => ({ ...t, workMs: t.calls.reduce((sum, call, i) => {
    const gap = i ? call - t.calls[i - 1]! : 0;
    return gap > IDLE_GAP_MS ? sum : sum + gap;
  }, 0) })).filter(t => t.calls.length > 0 && t.calls.at(-1)! > now.getTime() - ACTIVE_MS
    && (t.turns > MAX_TURNS || t.workMs > MAX_WORK_MS))
    .sort((a, b) => b.workMs - a.workMs || b.turns - a.turns);
}

/** The repo's folder name, never a path. T3 also keeps worktrees at `.t3/worktrees/Gits/<worktree>/<repo>`. */
export function repoFolder(cwd: string): string {
  if (!cwd) return "unknown folder";
  const repo = /\/\.t3\/worktrees\/[Gg]its\/[^/]+\/([^/]+)/.exec(cwd)?.[1] ?? repoFromCwd(cwd);
  return repo === "(other)" ? "other folder" : repo.replace(/[^\w.-]/g, "_");
}

const israel = (ms: number, options: Intl.DateTimeFormatOptions) => new Date(ms).toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", ...options });
const time = (ms: number) => israel(ms, { hour: "2-digit", minute: "2-digit" });
const dayTime = (ms: number) => `${israel(ms, { day: "numeric", month: "short" })} ${time(ms)}`;
const hours = (ms: number) => `${Math.floor(ms / HOUR)} h ${String(Math.floor(ms % HOUR / MIN)).padStart(2, "0")} min`;
const sessionId = (path: string) => /([0-9a-f]{8})(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl/.exec(basename(path))?.[1] ?? "unknown";

export function report(threads: Thread[], beats: Beat[], now: Date): string {
  const long = longThreads(threads, now), at = now.getTime();
  const lines = [`### tokenlayer-codex-long -> @orc (${time(at)} IST ${israel(at, { weekday: "short" })}) ${long.length} Codex threads past ${MAX_TURNS} turns or ${MAX_WORK_MS / HOUR} hours in the last day`];
  for (const machine of MACHINES) {
    const last = beats.find(b => b.machine === machine)?.last_ok;
    if (last !== undefined && at - last <= STALE_MS) continue;
    lines.push(`- ${machine.toUpperCase()}: no fresh data ${last === undefined ? "at all" : `since ${dayTime(last)}`}, so its threads may be missing here`);
  }
  for (const t of long.slice(0, MAX_LINES)) {
    lines.push(`- ${t.machine.toUpperCase()}, ${repoFolder(t.cwd)}, ${t.model || "unknown model"} ${t.effort || "unknown effort"}, ${t.turns} turns, `
      + `${hours(t.workMs)}, ${dayTime(t.calls[0]!)} to ${dayTime(t.calls.at(-1)!)}, id ${sessionId(t.path)}`);
  }
  if (long.length > MAX_LINES) lines.push(`and ${long.length - MAX_LINES} more`);
  return sanitizeOutput(lines.join("\n"));
}

/** Both reads on the live store. The client gives up a little after the server's own time limit. */
export function readLive(now: Date) {
  const ch = ClickHouse.fromEnv(loadEnvFiles(["~/.config/tokenlayer/clickhouse.env"]));
  return readCodexThreads(sql => ch.queryJSON(sql, AbortSignal.timeout((QUERY_LIMIT_S + 5) * 1000)), now);
}

type Options = {
  inbox: string; state: string; now: Date; log: (message: string) => void;
  read: (now: Date) => Promise<{ threads: Thread[]; beats: Beat[] }>;
};

/** Posts at the first run of an Israel day from 07:30. Never throws: a failed day is logged and tried again next run. */
export async function dailyCodexLong(o: Options): Promise<void> {
  const say = (message: string) => o.log("codex long threads: " + message);
  try {
    if (time(o.now.getTime()) < POST_FROM) return say("not due before " + POST_FROM);
    const day = o.now.toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" }), file = o.state + "/codex-long-last-day";
    if (existsSync(file) && readFileSync(file, "utf8").trim() === day) return say("already posted today");
    const { threads, beats } = await o.read(o.now);
    const post = report(threads, beats, o.now);
    // The new state is on disk before the post, so a state that cannot be written stops the post instead of repeating it.
    mkdirSync(o.state, { recursive: true });
    writeFileSync(file + ".tmp", day + "\n");
    appendFileSync(o.inbox, `\n${post}\n`);
    renameSync(file + ".tmp", file);
    say("posted");
  } catch (error) {
    say("failed, next run tries again: " + formatError(error).split("\n")[0]!.slice(0, 200));
  }
}

if (import.meta.main) {
  const now = new Date(), started = performance.now();
  const { threads, beats } = await readLive(now);
  writeOut(report(threads, beats, now));
  writeOut(`(printed, not posted; ${threads.length} threads read in ${Math.round(performance.now() - started)} ms)`);
}
