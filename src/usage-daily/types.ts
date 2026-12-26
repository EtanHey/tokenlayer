import { SESSION_RETENTION_DAYS } from "../lib/session-retention";

export type UsageDailySource = "rollup" | "backfill";

export type UsageClient =
  | "claude-code"
  | "claude-code-scripted"
  | "claude-cloud"
  | "codex-cli"
  | "codex-scripted"
  | "codex-desktop"
  | "t3-code"
  | "agent-sdk"
  | "t3-stamped"
  | "agy"
  | "kiro"
  | "other";

export type UsageDailyRow = {
  day: string;
  machine: string;
  harness: string;
  client: string;
  project: string;
  model: string;
  sessions: number;
  messages: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
  source: UsageDailySource;
  source_paths: number;
};

export type HarnessMonthRow = {
  harness: string;
  month: string;
  days: number;
  sessions: number;
  messages: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
};

export type ClientMonthRow = {
  client: string;
  month: string;
  days: number;
  sessions: number;
  messages: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
};

/**
 * Pure client classification shared by backfill (TS) and rollup (identical SQL twin).
 * Never guesses: unknown or missing entrypoints/originators map to `other`.
 *
 * A client is the launching app only when that app stamps its own name: T3 Code sets `CLAUDE_CODE_ENTRYPOINT=t3-code`
 * and Codex originator `T3 Code`; Codex Desktop names itself. `sdk-ts` is the Claude Agent SDK's own default, written
 * by any TypeScript SDK app (T3 Code wrote it too before it stamped itself), so it is `agent-sdk`: Claude ran headless
 * through the SDK, and what launched it is not recorded. The shipper still files sdk-ts transcripts under harness `t3`.
 *
 * A Claude transcript that carries T3's own stamp is `t3-stamped`, not `t3-code`: daily rows written before this split
 * folded sdk-ts into `t3-code`, so a Claude `t3-code` row can no longer prove T3 launched it, and a new client keeps the
 * proven rows apart from it. Codex (`T3 Code` originator) and native T3 Antigravity keep `t3-code`; each proves T3.
 */
export function resolveClient(harness: string, entrypoint: string, originator: string): UsageClient {
  if (entrypoint === "sdk-ts" && (harness === "t3" || harness === "claude")) return "agent-sdk";
  if (entrypoint === "t3-code" && (harness === "t3" || harness === "claude")) return "t3-stamped";
  if (harness === "t3") return "t3-code";
  if (harness === "antigravity") return "agy";
  if (harness === "claude-cloud") return "claude-cloud";
  if (harness === "kiro") return "kiro";
  if (harness === "claude") {
    if (entrypoint === "cli") return "claude-code";
    if (entrypoint === "sdk-cli") return "claude-code-scripted";
    if (entrypoint === "t3-code") return "t3-code";
    return "other";
  }
  if (harness === "codex") {
    if (originator === "codex-tui") return "codex-cli";
    if (originator === "codex_exec" || originator === "codex_sdk_ts") return "codex-scripted";
    if (originator === "Codex Desktop") return "codex-desktop";
    if (originator === "T3 Code") return "t3-code";
    return "other";
  }
  return "other";
}

/**
 * T3 Code drives Antigravity through ACP and keeps each native transcript at
 * `<profile>/antigravity-acp/brain/<session>/.system_generated/logs/transcript.jsonl`. The shipper stores those events
 * with harness `t3` (where it ran), so session_events' 30-day TTL applies to them. usage_daily records who ran as
 * harness `antigravity` and where as client `t3-code`, from that native path alone: a missing model never decides it.
 * The rollup SQL twin is `T3_ANTIGRAVITY_PATH_SQL`.
 */
export const T3_ANTIGRAVITY_PATH = /\/antigravity-acp\/brain\/[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/;
export const T3_ANTIGRAVITY_PATH_SQL = "/antigravity-acp/brain/[^/]+/[.]system_generated/logs/transcript[.]jsonl$";

/**
 * Whether a usage_daily row's live window follows the TTL-exempt Antigravity floor. Only standalone Antigravity
 * (client `agy`) is TTL-exempt in session_events; T3 Antigravity events are stored as harness `t3` and expire.
 */
export function usesAgyLiveFloor(r: { harness: string; client: string }): boolean {
  return r.harness === "antigravity" && r.client !== "t3-code";
}

/** The token counters usage_daily stores; each is checked on its own (reasoning is also inside output for Spend). */
export const DAILY_COUNTERS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "reasoning_tokens",
] as const;
export type DailyCounter = (typeof DAILY_COUNTERS)[number];
export type CounterDrop = { group: string; counter: DailyCounter; oldTokens: number; newTokens: number };

/**
 * Every group (by `groupOf`) where a counter summed over `next` is lower than over `prev`: a rewrite that would lose
 * stored tokens. Rows only in `next` can only raise a group. Sorted by group, then counter order.
 */
export function counterDrops(
  prev: Iterable<UsageDailyRow>,
  next: Iterable<UsageDailyRow>,
  groupOf: (r: UsageDailyRow) => string,
): CounterDrop[] {
  const sums = new Map<string, { old: number[]; new: number[] }>();
  const add = (r: UsageDailyRow, side: "old" | "new") => {
    const g = groupOf(r);
    let s = sums.get(g);
    if (!s) {
      s = { old: DAILY_COUNTERS.map(() => 0), new: DAILY_COUNTERS.map(() => 0) };
      sums.set(g, s);
    }
    const sum = s[side];
    DAILY_COUNTERS.forEach((c, i) => { sum[i] = (sum[i] ?? 0) + r[c]; });
  };
  for (const r of prev) add(r, "old");
  for (const r of next) add(r, "new");
  const out: CounterDrop[] = [];
  for (const g of [...sums.keys()].sort()) {
    const s = sums.get(g)!;
    DAILY_COUNTERS.forEach((counter, i) => {
      if (s.new[i]! < s.old[i]!) out.push({ group: g, counter, oldTokens: s.old[i]!, newTokens: s.new[i]! });
    });
  }
  return out;
}

export type MachineLiveFloor = {
  machine: string;
  /** First complete Israel day owned by live session_events for TTL-bound harnesses; null if none. */
  nonAgyLiveStartDay: string | null;
  /** Earliest Israel day present in session_events for TTL-exempt antigravity; null if none. */
  agyLiveStartDay: string | null;
  /** Raw earliest non-antigravity UTC day in session_events (diagnostic). */
  minNonAgyUtcDay: string | null;
};

export type LiveFloorInput = {
  machine: string;
  nonAgyRows: number;
  minUtcDay: string | null;
  minIlDay: string | null;
  agyRows: number;
  minAgyIlDay: string | null;
  nowMs: number;
};

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const RETENTION_MS = SESSION_RETENTION_DAYS * DAY_MS;

const israelDayFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Jerusalem",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const israelWallFmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jerusalem",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

// Asia/Jerusalem offset is always whole hours (+2 IST / +3 IDT) and DST switches on an exact UTC hour.
const dayByUtcHour = new Map<number, string>();

export function israelDay(ms: number): string {
  const hour = Math.floor(ms / HOUR_MS);
  const cached = dayByUtcHour.get(hour);
  if (cached !== undefined) return cached;
  const day = israelDayFmt.format(hour * HOUR_MS);
  if (dayByUtcHour.size < 200_000) dayByUtcHour.set(hour, day);
  return day;
}

/** Exact UTC epoch ms for 00:00:00 Asia/Jerusalem on `day` (YYYY-MM-DD). */
export function israelDayStartUtcMs(day: string): number {
  const nominal = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(nominal)) throw new Error(`invalid day: ${day}`);
  const target = `${day} 00:00:00`;
  for (const offsetHours of [2, 3]) {
    const candidate = nominal - offsetHours * HOUR_MS;
    if (israelWallFmt.format(candidate) === target) return candidate;
  }
  throw new Error(`cannot resolve Asia/Jerusalem midnight for ${day}`);
}

export function addDays(day: string, delta: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) throw new Error(`invalid day: ${day}`);
  return new Date(ms + delta * DAY_MS).toISOString().slice(0, 10);
}

export function parseIsoDay(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === value ? value : null;
}

/**
 * session_events partitions by UTC day with a 30-day TTL (antigravity exempt).
 * Because Israel time is UTC+2/+3, Israel day D starts at UTC (D-1) 21:00/22:00Z.
 * When the earliest surviving UTC day's Israel midnight has already crossed the 30-day TTL threshold,
 * UTC partition (minUtcDay - 1) was eligible to drop, leaving Israel day minUtcDay truncated (missing
 * 00:00..01:59/02:59 local). In that case liveStartDay advances to minUtcDay + 1 so backfill owns the
 * complete truncated boundary day and rollup owns strictly complete live days (zero gap, zero overlap).
 */
export function computeLiveFloor(input: LiveFloorInput): MachineLiveFloor {
  let nonAgyLiveStartDay: string | null = null;
  if (input.nonAgyRows > 0 && input.minUtcDay && input.minIlDay) {
    const boundaryStartUtcMs = israelDayStartUtcMs(input.minUtcDay);
    const truncatedByTtl = boundaryStartUtcMs + RETENTION_MS <= input.nowMs;
    nonAgyLiveStartDay = truncatedByTtl ? addDays(input.minUtcDay, 1) : input.minIlDay;
  }
  const agyLiveStartDay = input.agyRows > 0 && input.minAgyIlDay ? input.minAgyIlDay : null;
  return {
    machine: input.machine,
    nonAgyLiveStartDay,
    agyLiveStartDay,
    minNonAgyUtcDay: input.nonAgyRows > 0 ? input.minUtcDay : null,
  };
}

export function dailyRowKey(
  r: Pick<UsageDailyRow, "day" | "machine" | "harness" | "client" | "project" | "model">,
): string {
  return `${r.day}\0${r.machine}\0${r.harness}\0${r.client}\0${r.project}\0${r.model}`;
}

export function isActiveDailyRow(
  r: Pick<
    UsageDailyRow,
    "sessions" | "messages" | "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_creation_tokens" | "reasoning_tokens"
  >,
): boolean {
  return (
    r.sessions > 0 ||
    r.messages > 0 ||
    r.input_tokens > 0 ||
    r.output_tokens > 0 ||
    r.cache_read_tokens > 0 ||
    r.cache_creation_tokens > 0 ||
    r.reasoning_tokens > 0
  );
}

export function rowTotalTokens(
  r: Pick<
    UsageDailyRow,
    "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_creation_tokens" | "reasoning_tokens"
  >,
): number {
  // Reasoning is already part of output. Its separate counter still guards replacements.
  return r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_creation_tokens;
}

export function dailyMetricsEqual(a: UsageDailyRow, b: UsageDailyRow): boolean {
  return (
    a.sessions === b.sessions &&
    a.messages === b.messages &&
    a.input_tokens === b.input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.cache_read_tokens === b.cache_read_tokens &&
    a.cache_creation_tokens === b.cache_creation_tokens &&
    a.reasoning_tokens === b.reasoning_tokens &&
    a.source_paths === b.source_paths
  );
}

export function compareDailyRows(a: UsageDailyRow, b: UsageDailyRow): number {
  return (
    a.day.localeCompare(b.day) ||
    a.machine.localeCompare(b.machine) ||
    a.harness.localeCompare(b.harness) ||
    a.client.localeCompare(b.client) ||
    a.project.localeCompare(b.project) ||
    a.model.localeCompare(b.model)
  );
}
